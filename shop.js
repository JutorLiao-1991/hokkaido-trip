/* shop.js — 旅途購物清單：看到想買的東西，記下名稱、照片、在哪裡買；人走到附近時提醒。
   - 清單（不含照片）存在 Firestore 的 trips/{家庭代碼}_shop，每個項目以最後一次修改為準，兩支手機同步。
   - 每張照片各自一份文件 trips/{家庭代碼}_ph_{照片編號}（壓縮成約 100～300 KB 的 JPEG），手機裡快取在 Cache Storage「hk-photos」。
   - 提醒方式各手機自己選（存在這支手機）：跳窗／橫幅／關閉。只有 App 開著、定位開著時才會提醒（iPhone 網頁 App 不能背景定位）。
   - 地名轉座標：OpenStreetMap Nominatim（找店名、地名），找不到再用國土地理院地名檢索；都免金鑰。
   純函式放前面（tests/shop.test.js 會測），畫面接線在 attach。 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Shop = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ID_RE = /^[a-z0-9]{4,24}$/;
  const RADII = [200, 500, 1000, 3000, 8000];
  const HOKKAIDO = { s: 41.3, n: 45.6, w: 139.3, e: 146.0 };
  const REALERT_MS = 2 * 3600 * 1000;   // 一直待在範圍內：至少隔 2 小時才再跳一次
  const EXIT_PAD = 1.25;                  // 離開判定：超過範圍 1.25 倍（＋50 公尺）才算離開，避免在邊界來回跳

  /* ---------- 純函式 ---------- */
  function distM(a, b) {
    const R = 6371000, r = x => x * Math.PI / 180, dLat = r(b.lat - a.lat), dLng = r(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  function fmtDist(m) { return m < 1000 ? Math.round(m / 10) * 10 + ' 公尺' : (m < 10000 ? (m / 1000).toFixed(1) : Math.round(m / 1000)) + ' 公里'; }
  function fmtR(r) { return r < 1000 ? r + ' 公尺' : (r / 1000) + ' 公里'; }
  function snapR(m) {
    let best = RADII[0];
    RADII.forEach(r => { if (Math.abs(Math.log(r / m)) < Math.abs(Math.log(best / m))) best = r; });
    return best;
  }
  // 依地點大小決定提醒範圍：城市（小樽）大、店家小。bb = [南, 北, 西, 東]
  function radiusFromBox(bb) {
    if (!bb || bb.length !== 4) return 500;
    const s = +bb[0], n = +bb[1], w = +bb[2], e = +bb[3];
    if ([s, n, w, e].some(x => !isFinite(x))) return 500;
    return snapR(Math.max(150, distM({ lat: s, lng: w }, { lat: n, lng: e }) / 2 * 0.5));
  }
  const str = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  function normItem(x) {
    if (!x || typeof x !== 'object' || typeof x.ts !== 'number') return null;
    const o = { t: str(x.t, 60), pl: str(x.pl, 80), n: str(x.n, 200), ph: typeof x.ph === 'string' && ID_RE.test(x.ph) ? x.ph : '', v: !!x.v, del: !!x.del, ts: x.ts };
    if (typeof x.lat === 'number' && typeof x.lng === 'number' && Math.abs(x.lat) <= 90 && Math.abs(x.lng) <= 180) {
      o.lat = Math.round(x.lat * 1e6) / 1e6; o.lng = Math.round(x.lng * 1e6) / 1e6;
      o.r = typeof x.r === 'number' && x.r >= 50 && x.r <= 20000 ? Math.round(x.r) : 500;
    }
    return o;
  }
  function emptyState() { return { i: {} }; }
  function norm(s) {
    const o = emptyState();
    if (s && s.i && typeof s.i === 'object') Object.keys(s.i).forEach(id => { if (!ID_RE.test(id)) return; const x = normItem(s.i[id]); if (x) o.i[id] = x; });
    return o;
  }
  function merge(a, b) {
    const x = norm(a), y = norm(b), o = emptyState();
    new Set(Object.keys(x.i).concat(Object.keys(y.i))).forEach(id => {
      const p = x.i[id], q = y.i[id];
      o.i[id] = !p ? q : !q ? p : (q.ts > p.ts ? q : p);
    });
    return o;
  }
  function same(a, b) { return JSON.stringify(norm(a)) === JSON.stringify(norm(b)); }
  function newId(ts, rnd) { return 's' + ts.toString(36) + (rnd || Math.random().toString(36).slice(2, 6)); }
  function put(st, id, fields, ts) {
    const n = norm(st), cur = n.i[id] || { t: '', pl: '', n: '', ph: '', v: false, del: false };
    const next = Object.assign({}, cur, fields, { ts: ts });
    if (fields && fields.lat == null && 'lat' in fields) { delete next.lat; delete next.lng; delete next.r; }
    const x = normItem(next); if (x) n.i[id] = x;
    return n;
  }
  function items(st) { const n = norm(st); return Object.keys(n.i).filter(id => !n.i[id].del).map(id => Object.assign({ id: id }, n.i[id])); }
  function pendingCount(st) { return items(st).filter(x => !x.v).length; }
  // 範圍內、還沒買的項目（依距離排序）
  function nearby(st, pos) {
    if (!pos) return [];
    return items(st).filter(x => !x.v && x.lat != null).map(x => Object.assign(x, { d: distM(pos, x) })).filter(x => x.d <= x.r).sort((a, b) => a.d - b.d);
  }
  /* 追蹤進出範圍：mem = {id: {in, at}}。回傳新的 mem 與這次該提醒的項目編號。
     剛進入範圍 → 提醒；一直在範圍內 → 上次提醒超過 2 小時才再提醒；超出範圍 1.25 倍才算離開。 */
  function track(mem, st, pos, now) {
    const m = {}, fire = [];
    Object.keys(mem || {}).forEach(k => { m[k] = Object.assign({}, mem[k]); });
    if (!pos) return { mem: m, fire: fire };
    items(st).forEach(x => {
      if (x.v || x.lat == null) { delete m[x.id]; return; }
      const d = distM(pos, x), prev = m[x.id];
      if (d <= x.r) {
        if (!prev || !prev.in || now - (prev.at || 0) >= REALERT_MS) { fire.push(x.id); m[x.id] = { in: true, at: now }; }
      } else if (prev && prev.in && d > x.r * EXIT_PAD + 50) m[x.id] = { in: false, at: prev.at };
    });
    Object.keys(m).forEach(k => { const x = norm(st).i[k]; if (!x || x.del) delete m[k]; });
    return { mem: m, fire: fire };
  }
  const inBox = (p, b) => p.lat >= b.s && p.lat <= b.n && p.lng >= b.w && p.lng <= b.e;
  function parseNominatim(json) {
    return (Array.isArray(json) ? json : []).map(r => {
      const lat = +r.lat, lng = +r.lon; if (!isFinite(lat) || !isFinite(lng)) return null;
      const parts = String(r.display_name || '').split(',').map(s => s.trim()).filter(Boolean);
      const name = r.name || parts[0] || '';
      const sub = parts.filter(p => p !== name && !/^\d{3}-?\d{4}$/.test(p) && p !== '日本' && p !== '北海道').slice(0, 2).join('・');
      return { name: name, sub: sub, lat: lat, lng: lng, r: radiusFromBox(r.boundingbox) };
    }).filter(Boolean);
  }
  function parseGsi(json) {
    return (Array.isArray(json) ? json : []).map(r => {
      const c = r && r.geometry && r.geometry.coordinates; if (!c) return null;
      const lat = +c[1], lng = +c[0]; if (!isFinite(lat) || !isFinite(lng)) return null;
      return { name: String((r.properties && r.properties.title) || ''), sub: '國土地理院', lat: lat, lng: lng, r: 1000 };
    }).filter(Boolean).filter(p => inBox(p, HOKKAIDO)).slice(0, 6);
  }
  // 地圖縮放：讓範圍圓大約佔畫面寬度的六成
  const mpp = (lat, z) => 156543.03392 * Math.cos(lat * Math.PI / 180) / Math.pow(2, z);
  function zFor(r, lat, w) { return Math.max(6, Math.min(17, Math.floor(Math.log2(156543.03392 * Math.cos(lat * Math.PI / 180) * (w * 0.3) / r)))); }

  /* ---------- 畫面接線 ---------- */
  function attach(o) {
    // o: {doc, load, save, toast, fetch, cloud:{pid,key}, code(), getPos(), map: HKMap, ux(), places(), onChange(), wantGeo(), now()}
    const doc = o.doc, $ = id => doc.getElementById(id), W = doc.defaultView || {};
    let st = norm(o.load('hk.shop', null));
    let mem = o.load('hk.shopSeen', {}) || {};
    let up = o.load('hk.shopUp', []) || [];       // 還沒上傳成功的照片編號
    let mode = o.load('hk.shopMode', 'banner');    // 這支手機：pop 跳窗／banner 橫幅／off 關閉
    let view = 'list', F = null, timer = null, syncing = false, popIds = [], lastMsg = '', doneOpen = false;
    const urls = {}, mem64 = {};

    /* ---- 照片：壓縮、快取、雲端 ---- */
    const PHOTO_CACHE = 'hk-photos';
    const photoKey = id => new W.Request(new W.URL('./__hkphoto/' + id + '.jpg', W.location.href).href);
    function dataToBlob(d) {
      const m = /^data:([^;,]+);base64,(.*)$/.exec(d || ''); if (!m) return null;
      const bin = W.atob(m[2]), a = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
      return new W.Blob([a], { type: m[1] });
    }
    function blobToData(b) { return new Promise((ok, no) => { const r = new W.FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(r.error); r.readAsDataURL(b); }); }
    async function cachePut(id, data) {
      mem64[id] = data;
      try { if (W.caches) { const c = await W.caches.open(PHOTO_CACHE); await c.put(photoKey(id), new W.Response(dataToBlob(data), { headers: { 'Content-Type': 'image/jpeg' } })); delete mem64[id]; } } catch (e) { /* 留在記憶體 */ }
    }
    async function cacheGet(id) {
      if (mem64[id]) return dataToBlob(mem64[id]);
      try { if (W.caches) { const c = await W.caches.open(PHOTO_CACHE), r = await c.match(photoKey(id)); if (r) return await r.blob(); } } catch (e) { /* ignore */ }
      return null;
    }
    async function photoURL(id) {
      if (!id) return null;
      if (urls[id]) return urls[id];
      let b = await cacheGet(id);
      if (!b && o.code()) { try { const d = await cloudGetPhoto(id); if (d) { await cachePut(id, d); b = dataToBlob(d); } } catch (e) { /* 沒網路 */ } }
      if (!b) return null;
      urls[id] = W.URL.createObjectURL(b);
      return urls[id];
    }
    function fillPhotos(scope) {
      (scope || doc).querySelectorAll('img[data-ph]').forEach(img => {
        const id = img.getAttribute('data-ph');
        photoURL(id).then(u => { if (u) { img.src = u; img.classList.add('ok'); } else img.classList.add('miss'); });
      });
    }
    function loadImage(file) {
      return new Promise((ok, no) => {
        const u = W.URL.createObjectURL(file), im = new W.Image();
        im.onload = () => { ok(im); W.setTimeout(() => W.URL.revokeObjectURL(u), 1000); };
        im.onerror = () => { W.URL.revokeObjectURL(u); no(new Error('讀不到這張照片')); };
        im.src = u;
      });
    }
    async function shrink(file) {
      const im = await loadImage(file);
      let max = 1100, q = 0.72, out = '';
      for (let k = 0; k < 5; k++) {
        const s = Math.min(1, max / Math.max(im.naturalWidth || im.width, im.naturalHeight || im.height));
        const c = doc.createElement('canvas'); c.width = Math.max(1, Math.round((im.naturalWidth || im.width) * s)); c.height = Math.max(1, Math.round((im.naturalHeight || im.height) * s));
        const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(im, 0, 0, c.width, c.height);
        out = c.toDataURL('image/jpeg', q);
        if (out.length < 450000) break;
        max = Math.round(max * 0.8); q = Math.max(0.45, q - 0.08);
      }
      return out;
    }

    /* ---- Firestore REST ---- */
    const docUrl = (name, write) => 'https://firestore.googleapis.com/v1/projects/' + o.cloud.pid + '/databases/(default)/documents/trips/' + name + '?' + (write ? 'updateMask.fieldPaths=data&' : '') + 'key=' + encodeURIComponent(o.cloud.key);
    async function getDoc(name) {
      const r = await o.fetch(docUrl(name, false));
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('讀取失敗（' + r.status + '）');
      const j = await r.json(); return (j && j.fields && j.fields.data && j.fields.data.stringValue) || null;
    }
    async function putDoc(name, text) {
      const r = await o.fetch(docUrl(name, true), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: { data: { stringValue: text } } }) });
      if (!r.ok) throw new Error('寫入失敗（' + r.status + '）');
    }
    const cloudGetPhoto = id => getDoc(o.code() + '_ph_' + id);

    async function runSync(loud) {
      const code = o.code();
      if (!code) { if (loud) o.toast('還沒有家庭代碼，清單只存在這支手機'); return; }
      if (syncing) return; syncing = true;
      try {
        // 1. 先上傳照片（對方看到清單時照片已經在雲端）
        for (const id of up.slice()) {
          const b = await cacheGet(id);
          if (b) await putDoc(code + '_ph_' + id, await blobToData(b));
          up = up.filter(x => x !== id); o.save('hk.shopUp', up);
        }
        // 2. 清單：讀雲端 → 合併 → 有差異才寫回
        const raw = await getDoc(code + '_shop');
        const remote = raw ? norm(JSON.parse(raw)) : emptyState();
        const m = merge(st, remote);
        if (!same(m, remote)) await putDoc(code + '_shop', JSON.stringify(m));
        const changed = !same(m, st);
        st = m; o.save('hk.shop', st);
        // 3. 預先抓下對方新增的照片，出門沒訊號也看得到
        for (const x of items(st)) if (x.ph && !(await cacheGet(x.ph))) { try { const d = await cloudGetPhoto(x.ph); if (d) await cachePut(x.ph, d); } catch (e) { /* 下次再抓 */ } }
        lastMsg = '已同步 ' + o.now().toTimeString().slice(0, 5);
        if (changed) { refresh(); o.onChange(); }
        if (loud) o.toast('購物清單已同步');
      } catch (e) {
        lastMsg = '同步失敗：' + e.message + '（先存在這支手機）';
        if (loud) o.toast(lastMsg);
      } finally { syncing = false; const el = $('shop-msg'); if (el) el.textContent = lastMsg; }
    }
    function soon() { W.clearTimeout(timer); timer = W.setTimeout(() => runSync(false), 1200); }
    function commit(next) { st = next; o.save('hk.shop', st); soon(); refresh(); o.onChange(); }

    /* ---- 清單畫面 ---- */
    function isOpen() { return $('shop').className.indexOf('open') >= 0; }
    function open() { view = 'list'; F = null; $('shop').className = 'sheet open'; refresh(); runSync(false); }
    function close() { $('shop').className = 'sheet'; view = 'list'; F = null; }
    function refresh() { if (isOpen() && view === 'list') $('shop-in').innerHTML = listHTML(); if (isOpen() && view === 'list') fillPhotos($('shop-in')); badge(); }
    function badge() {
      const b = $('shop-badge'), n = pendingCount(st), near = nearby(st, o.getPos()).length;
      if (b) { b.textContent = n ? String(n) : ''; b.className = near ? 'near' : ''; }
      const t = $('shop-tab'); if (t) t.classList.toggle('near', !!near);
    }
    function itemHTML(x, pos) {
      const d = pos && x.lat != null ? distM(pos, x) : null;
      const where = x.lat != null ? '📍 ' + esc(x.pl || '指定位置') + '・範圍 ' + fmtR(x.r) + (d != null ? '・離你 ' + fmtDist(d) : '') : (x.pl ? '📍 ' + esc(x.pl) + '（沒定位置，不會提醒）' : '沒設地點，不會提醒');
      return '<li class="si' + (x.v ? ' done' : '') + (d != null && d <= x.r && !x.v ? ' near' : '') + '">' +
        '<button class="pck" data-s="toggle" data-id="' + x.id + '" aria-label="' + (x.v ? '改回還沒買' : '標為買到了') + '">' + (x.v ? '✔' : '') + '</button>' +
        (x.ph ? '<button class="si-phb" data-s="zoom" data-id="' + x.id + '" aria-label="看大圖"><img class="si-ph" data-ph="' + x.ph + '" alt=""></button>' : '<div class="si-ph none">🛍</div>') +
        '<div class="si-t"><b>' + esc(x.t) + '</b><small>' + where + '</small>' + (x.n ? '<small>' + esc(x.n) + '</small>' : '') + '</div>' +
        '<button class="si-ed" data-s="edit" data-id="' + x.id + '" aria-label="修改">✎</button></li>';
    }
    function listHTML() {
      const pos = o.getPos(), all = items(st);
      const dist = x => (pos && x.lat != null ? distM(pos, x) : Infinity);
      const todo = all.filter(x => !x.v).sort((a, b) => { const na = dist(a) <= (a.r || 0), nb = dist(b) <= (b.r || 0); return na !== nb ? (na ? -1 : 1) : a.ts - b.ts; });
      const done = all.filter(x => x.v).sort((a, b) => b.ts - a.ts);
      const mbtn = (k, label) => '<button class="chip' + (mode === k ? ' on' : '') + '" data-s="mode" data-v="' + k + '">' + label + '</button>';
      return '<div class="row2" style="justify-content:space-between;align-items:center"><b style="font-size:20px">🛍 旅途購物清單</b><button class="big sub" data-s="close">關閉</button></div>' +
        '<div class="d-note">看到想買的就記下來：名稱、照片、在哪裡買。人到了附近，App 會提醒。兩支手機用家庭代碼同步。</div>' +
        '<button class="addstop" data-s="new">＋ 記一樣想買的東西</button>' +
        (todo.length ? '<ul class="slist">' + todo.map(x => itemHTML(x, pos)).join('') + '</ul>' : '<div class="notice">還沒有要買的東西。</div>') +
        (done.length ? '<button class="si-fold" data-s="fold">' + (doneOpen ? '▾' : '▸') + ' 已買到（' + done.length + '）</button>' + (doneOpen ? '<ul class="slist">' + done.map(x => itemHTML(x, pos)).join('') + '</ul>' : '') : '') +
        '<h2>🔔 這支手機的提醒方式</h2>' +
        '<div class="row2">' + mbtn('pop', '跳窗提醒') + mbtn('banner', '上方橫幅') + mbtn('off', '不提醒') + '</div>' +
        '<div class="d-note" style="margin-top:6px">每支手機各自設定。要打開 App、打開定位才會提醒；iPhone 的網頁 App 沒辦法在背景（鎖螢幕、App 關著）提醒。旅程期間打開 App 會自動開定位。</div>' +
        '<div class="row2"><button class="big sub" data-s="preview">預覽提醒長怎樣</button><button class="big sub" data-s="sync">立即同步</button></div>' +
        '<div id="shop-msg" class="d-note" style="margin-top:6px">' + esc(lastMsg || (o.code() ? '' : '還沒有家庭代碼，清單只存在這支手機')) + '</div>';
    }

    /* ---- 新增／修改 ---- */
    function openForm(id) {
      const x = id ? norm(st).i[id] : null;
      F = { id: id || null, t: x ? x.t : '', pl: x ? x.pl : '', n: x ? x.n : '', ph: x ? x.ph : '', newPh: null, dropPh: false, busy: false,
        loc: x && x.lat != null ? { lat: x.lat, lng: x.lng } : null, r: x && x.r ? x.r : 500, z: null, res: null };
      view = 'form';
      $('shop-in').innerHTML = formHTML(); W.scrollTo && $('shop').scrollTo && $('shop').scrollTo(0, 0);
      fillPhotos($('shop-in')); showMap();
      if (!id) { const t = $('sf-t'); if (t) t.focus(); }
    }
    function formHTML() {
      const places = (o.places() || []).slice(0, 80);
      return '<div class="row2" style="justify-content:space-between;align-items:center"><b style="font-size:19px">' + (F.id ? '修改' : '記一樣想買的') + '</b><button class="big sub" data-s="back">取消</button></div>' +
        '<h2>想買什麼</h2><input type="text" id="sf-t" maxlength="60" placeholder="例如：六花亭奶油葡萄夾心" value="' + esc(F.t) + '">' +
        '<h2>照片（可不放）</h2><div id="sf-phbox">' + phBoxHTML() + '</div>' +
        '<label class="big filepick" id="sf-pick">📷 拍照或選照片<input type="file" id="sf-file" accept="image/*" hidden></label>' +
        '<h2>在哪裡買</h2>' +
        '<div class="sf-q"><input type="text" id="sf-pl" maxlength="80" placeholder="例如：小樽、北一硝子、狸小路" value="' + esc(F.pl) + '" enterkeyhint="search"><button class="big" data-s="find">🔎 找位置</button></div>' +
        '<div id="sf-res"></div>' +
        '<div class="row2"><button class="big sub" data-s="here">📍 用我現在的位置</button><button class="big sub" data-s="pickmap">🗺 直接在地圖上點</button></div>' +
        (places.length ? '<select id="sf-trip" class="sf-sel"><option value="">從行程裡的地點選…</option>' + places.map((p, i) => '<option value="' + i + '">' + esc(p.label) + '</option>').join('') + '</select>' : '') +
        '<div id="sf-mapwrap" style="display:none">' +
        '<div class="d-note" style="margin:10px 0 6px">拖動地圖，讓中間的圖釘對準要買的地方。人進到圓圈裡就會提醒。</div>' +
        '<div id="sf-map" class="sf-map"><div id="sf-tiles" class="sf-tiles"></div><div id="sf-circle" class="sf-circle"></div><div class="sf-pin">📍</div>' +
        '<div class="sf-zoom"><button class="mp-fab sm" data-s="zin" aria-label="放大">＋</button><button class="mp-fab sm" data-s="zout" aria-label="縮小">－</button></div><div class="mp-attr">出典：国土地理院</div></div>' +
        '<div class="d-note" style="margin-top:8px">提醒範圍</div><div class="row2" id="sf-radii">' + radiiHTML() + '</div>' +
        '<div class="row2"><button class="big sub" data-s="noloc">不設地點（只記在清單）</button></div></div>' +
        '<h2>備註（可不填）</h2><input type="text" id="sf-n" maxlength="200" placeholder="例如：要 12 入、幫媽媽買" value="' + esc(F.n) + '">' +
        '<div class="row2" style="margin-top:18px"><button class="big" data-s="save">儲存</button>' + (F.id ? '<button class="big sub sf-del" data-s="del">🗑 刪除</button>' : '') + '</div>';
    }
    function phBoxHTML() {
      if (F.newPh) return '<div class="sf-ph"><img src="' + F.newPh + '" alt=""><button class="big sub" data-s="rmph">移除照片</button></div>';
      if (F.ph && !F.dropPh) return '<div class="sf-ph"><img data-ph="' + F.ph + '" alt=""><button class="big sub" data-s="rmph">移除照片</button></div>';
      return '';
    }
    const radiiHTML = () => RADII.map(r => '<button class="chip' + (F && F.r === r ? ' on' : '') + '" data-s="r" data-v="' + r + '">' + fmtR(r) + '</button>').join('');
    function readForm() { ['t', 'pl', 'n'].forEach(k => { const e = $('sf-' + k); if (e) F[k] = e.value.trim(); }); }
    function setLoc(p, r, label) {
      F.loc = { lat: p.lat, lng: p.lng };
      if (r) F.r = r;
      F.z = null;
      if (label != null) { const e = $('sf-pl'); if (e && !e.value.trim()) { e.value = label; F.pl = label; } }
      showMap();
    }
    function showMap() {
      const wrap = $('sf-mapwrap'); if (!wrap) return;
      wrap.style.display = F.loc ? 'block' : 'none';
      const rr = $('sf-radii'); if (rr) rr.innerHTML = radiiHTML();
      if (!F.loc) return;
      const box = $('sf-map');
      if (F.z == null) F.z = zFor(F.r, F.loc.lat, box.clientWidth || 340);
      drawMap();
    }
    function drawMap() {
      const box = $('sf-map'), H = o.map; if (!box || !F || !F.loc || !H) return;
      const w = box.clientWidth || 340, h = box.clientHeight || 260, T = H.tilesFor(F.loc, F.z, w, h), tl = $('sf-tiles'), keep = {};
      T.list.forEach(t => {
        let im = tl.querySelector('[data-k="' + t.key + '"]');
        if (!im) { im = doc.createElement('img'); im.setAttribute('data-k', t.key); im.alt = ''; im.draggable = false; im.src = t.url; tl.appendChild(im); }
        im.style.cssText = 'left:' + t.left + 'px;top:' + t.top + 'px;width:' + t.size + 'px;height:' + t.size + 'px';
        keep[t.key] = 1;
      });
      Array.prototype.slice.call(tl.children).forEach(im => { if (!keep[im.getAttribute('data-k')]) im.remove(); });
      const pr = F.r / mpp(F.loc.lat, F.z), c = $('sf-circle');
      c.style.cssText = 'width:' + 2 * pr + 'px;height:' + 2 * pr + 'px;left:' + (w / 2 - pr) + 'px;top:' + (h / 2 - pr) + 'px';
    }
    function bindMapDrag() {
      let start = null;
      doc.addEventListener('pointerdown', e => {
        const box = e.target.closest && e.target.closest('#sf-map'); if (!box || !F || !F.loc || e.target.closest('button')) return;
        start = { x: e.clientX, y: e.clientY, c: F.loc, id: e.pointerId }; try { box.setPointerCapture(e.pointerId); } catch (er) { /* ignore */ }
      });
      doc.addEventListener('pointermove', e => {
        if (!start || e.pointerId !== start.id || !F) return;
        const box = $('sf-map'), w = box.clientWidth, h = box.clientHeight;
        F.loc = o.map.toLL(start.c, F.z, w, h, w / 2 - (e.clientX - start.x), h / 2 - (e.clientY - start.y));
        drawMap(); e.preventDefault();
      });
      const end = e => { if (start && e.pointerId === start.id) start = null; };
      doc.addEventListener('pointerup', end); doc.addEventListener('pointercancel', end);
    }
    async function find() {
      readForm();
      const q = F.pl; if (!q) { o.toast('先輸入地名或店名'); return; }
      const box = $('sf-res'); box.innerHTML = '<div class="d-note">搜尋中…</div>';
      let res = [];
      try {
        const u = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&countrycodes=jp&accept-language=ja&bounded=1&viewbox=' +
          [HOKKAIDO.w, HOKKAIDO.n, HOKKAIDO.e, HOKKAIDO.s].join(',') + '&q=' + encodeURIComponent(q);
        const r = await o.fetch(u, { headers: { 'Accept': 'application/json' } }); if (r.ok) res = parseNominatim(await r.json());
      } catch (e) { /* 換下一個 */ }
      if (!res.length) {
        try { const r = await o.fetch('https://msearch.gsi.go.jp/address-search/AddressSearch?q=' + encodeURIComponent(q)); if (r.ok) res = parseGsi(await r.json()); } catch (e) { /* ignore */ }
      }
      F.res = res;
      if (!$('sf-res')) return;
      if (!res.length) { $('sf-res').innerHTML = '<div class="notice warn">找不到「' + esc(q) + '」。可以試試日文名稱（例如 白い恋人パーク），或按「直接在地圖上點」自己放圖釘。</div>'; return; }
      $('sf-res').innerHTML = '<div class="d-note">選一個最像的：</div>' + res.map((p, i) => '<button class="sf-hit" data-s="hit" data-v="' + i + '"><b>' + esc(p.name) + '</b><small>' + esc(p.sub) + '・預設範圍 ' + fmtR(p.r) + '</small></button>').join('');
      if (res.length === 1) setLoc(res[0], res[0].r);
    }
    function here() {
      const p = o.getPos();
      const use = q => { setLoc(q, 200); reverse(q); o.toast('已放在你現在的位置'); };
      if (p) { use(p); return; }
      const g = W.navigator && W.navigator.geolocation; if (!g) { o.toast('這支手機不能定位'); return; }
      o.toast('定位中…');
      g.getCurrentPosition(x => use({ lat: x.coords.latitude, lng: x.coords.longitude }), err => o.toast('定位失敗：' + err.message), { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
    }
    async function reverse(p) {
      const e = $('sf-pl'); if (!e || e.value.trim()) return;
      try {
        const r = await o.fetch('https://mreversegeocoder.gsi.go.jp/reverse-geocoder/LonLatToAddress?lat=' + p.lat.toFixed(6) + '&lon=' + p.lng.toFixed(6));
        const a = r.ok && o.map && o.map.addrFrom(await r.json());
        const e2 = $('sf-pl'); if (a && e2 && !e2.value.trim()) { e2.value = a.text.replace(/^北海道/, ''); F.pl = e2.value; }
      } catch (er) { /* 不填也沒關係 */ }
    }
    async function onFile(ev) {
      const f = ev.target.files && ev.target.files[0]; if (!f) return;
      const pick = $('sf-pick'); if (pick) pick.classList.add('busy');
      F.busy = true;
      try { F.newPh = await shrink(f); F.dropPh = false; $('sf-phbox').innerHTML = phBoxHTML(); }
      catch (e) { o.toast(e.message || '照片處理失敗'); }
      finally { F.busy = false; ev.target.value = ''; const p2 = $('sf-pick'); if (p2) p2.classList.remove('busy'); }
    }
    async function saveForm() {
      readForm();
      if (F.busy) { o.toast('照片還在處理，稍等一下'); return; }
      if (!F.t) { o.toast('請先輸入想買什麼'); const t = $('sf-t'); if (t) t.focus(); return; }
      const ts = o.now().getTime(), id = F.id || newId(ts);
      let ph = F.dropPh ? '' : F.ph;
      if (F.newPh) {
        ph = 'p' + ts.toString(36) + Math.random().toString(36).slice(2, 6);
        await cachePut(ph, F.newPh); up.push(ph); o.save('hk.shopUp', up);
      }
      const fields = { t: F.t, pl: F.pl, n: F.n, ph: ph, del: false };
      if (F.loc) { fields.lat = F.loc.lat; fields.lng = F.loc.lng; fields.r = F.r; } else fields.lat = null;
      const isNew = !F.id;
      // 就站在這裡記下來的東西，不用馬上跳提醒自己
      const p = o.getPos();
      if (p && F.loc && distM(p, F.loc) <= F.r) { mem[id] = { in: true, at: ts }; o.save('hk.shopSeen', mem); }
      view = 'list'; F = null;
      commit(put(st, id, fields, ts));
      if (o.ux() && o.ux().play) o.ux().play('done');
      o.toast(isNew ? '已加入購物清單' : '已更新');
    }

    /* ---- 提醒 ---- */
    function check() {
      const pos = o.getPos(), r = track(mem, st, pos, o.now().getTime());
      if (JSON.stringify(r.mem) !== JSON.stringify(mem)) { mem = r.mem; o.save('hk.shopSeen', mem); }
      if (r.fire.length && mode === 'pop') showPop(r.fire);
      badge();
      if ($('shop-pop').className.indexOf('open') >= 0 && !popIds.preview) updatePop();
    }
    function popItemHTML(x, pos, fresh) {
      const d = pos && x.lat != null ? distM(pos, x) : null;
      return '<div class="sp-it' + (fresh ? ' fresh' : '') + '">' + (x.ph ? '<img class="sp-ph" data-ph="' + x.ph + '" alt="">' : '') +
        '<div class="sp-t">' + esc(x.t) + '</div><div class="sp-w">📍 ' + esc(x.pl || '指定位置') + (d != null ? '・離你 ' + fmtDist(d) : '') + '</div>' +
        (x.n ? '<div class="sp-n">' + esc(x.n) + '</div>' : '') +
        '<div class="row2"><button class="big" data-s="pop-done" data-id="' + x.id + '">✔ 買到了</button>' +
        (x.lat != null ? '<a class="big sub sp-nav" href="https://www.google.com/maps/dir/?api=1&destination=' + x.lat + ',' + x.lng + '&travelmode=walking" target="_blank" rel="noopener">🧭 帶我去</a>' : '') + '</div></div>';
    }
    function showPop(ids, preview) {
      popIds = ids.slice(); if (preview) popIds.preview = true;
      $('shop-pop').className = 'shop-pop open';
      updatePop(preview);
      const u = o.ux(); if (u && u.play) u.play('alert');
      try { if (W.navigator && W.navigator.vibrate) W.navigator.vibrate([200, 100, 200]); } catch (e) { /* ignore */ }
    }
    function updatePop(preview) {
      const pos = o.getPos();
      let list = preview ? items(st).filter(x => popIds.indexOf(x.id) >= 0) : nearby(st, pos);
      if (!list.length) { closePop(); return; }
      const head = preview ? '這是預覽（實際會在人到附近時跳出）' : (list.length === 1 ? '這附近有 1 樣要買' : '這附近有 ' + list.length + ' 樣要買');
      $('shop-pop-in').innerHTML = '<div class="sp-head">🛍 ' + esc(head) + '</div>' + list.map(x => popItemHTML(x, pos, popIds.indexOf(x.id) >= 0)).join('') +
        '<button class="big sub sp-close" data-s="pop-close">知道了</button>';
      fillPhotos($('shop-pop-in'));
    }
    function closePop() { $('shop-pop').className = 'shop-pop'; popIds = []; }
    function bannerHTML() {
      if (mode !== 'banner') return '';
      const near = nearby(st, o.getPos()); if (!near.length) return '';
      const names = near.slice(0, 3).map(x => esc(x.t)).join('、') + (near.length > 3 ? ' 等 ' + near.length + ' 樣' : '');
      return '<div class="notice shopbn" data-s="open">🛍 附近要買：<b>' + names + '</b><button class="link">看清單</button></div>';
    }
    function viewPhoto(id) {
      const x = norm(st).i[id]; if (!x || !x.ph) return;
      $('shop-view').innerHTML = '<img data-ph="' + x.ph + '" alt=""><div class="sv-t">' + esc(x.t) + '</div><div class="px">點任何地方關閉</div>';
      $('shop-view').className = 'shop-view open'; fillPhotos($('shop-view'));
    }

    /* ---- 事件 ---- */
    function onClick(ev) {
      const t = ev.target && ev.target.closest && ev.target.closest('[data-s]'); if (!t) return;
      const a = t.getAttribute('data-s'), id = t.getAttribute('data-id'), v = t.getAttribute('data-v'), ts = o.now().getTime();
      const u = o.ux();
      if (a === 'open') open();
      else if (a === 'close') close();
      else if (a === 'new') openForm(null);
      else if (a === 'edit') openForm(id);
      else if (a === 'back') { view = 'list'; F = null; refresh(); }
      else if (a === 'toggle') { const x = norm(st).i[id]; if (x) { commit(put(st, id, { v: !x.v }, ts)); if (u && u.play) u.play(x.v ? 'undo' : 'done'); } }
      else if (a === 'fold') { doneOpen = !doneOpen; refresh(); }
      else if (a === 'zoom') viewPhoto(id);
      else if (a === 'mode') { mode = v; o.save('hk.shopMode', mode); refresh(); o.onChange(); if (mode !== 'off') o.wantGeo(); o.toast(mode === 'pop' ? '這支手機：到附近時跳窗提醒' : mode === 'banner' ? '這支手機：到附近時在上方顯示橫幅' : '這支手機：不提醒'); }
      else if (a === 'preview') { const L = items(st).filter(x => !x.v).slice(0, 2); if (!L.length) { o.toast('先加一樣東西才能預覽'); return; } if (mode === 'banner') o.toast('橫幅模式：到附近時，畫面上方會出現「🛍 附近要買：' + L[0].t + '」'); else showPop(L.map(x => x.id), true); }
      else if (a === 'sync') runSync(true);
      else if (a === 'find') find();
      else if (a === 'hit') { const p = F && F.res && F.res[+v]; if (p) { setLoc(p, p.r); doc.querySelectorAll('.sf-hit').forEach(b => b.classList.toggle('on', b === t)); } }
      else if (a === 'here') here();
      else if (a === 'pickmap') { const p = (F.loc) || o.getPos() || { lat: 43.0687, lng: 141.3507 }; setLoc(p, F.r); }
      else if (a === 'noloc') { F.loc = null; F.res = null; const r = $('sf-res'); if (r) r.innerHTML = ''; showMap(); o.toast('不設地點：會記在清單，但不會提醒'); }
      else if (a === 'r') { F.r = +v; if (F.loc) F.z = zFor(F.r, F.loc.lat, $('sf-map').clientWidth || 340); showMap(); }
      else if (a === 'zin' || a === 'zout') { F.z = Math.max(6, Math.min(17.5, F.z + (a === 'zin' ? 1 : -1))); drawMap(); }
      else if (a === 'rmph') { F.newPh = null; F.dropPh = true; $('sf-phbox').innerHTML = ''; }
      else if (a === 'save') saveForm();
      else if (a === 'del') { if (u && u.confirmTap && !u.confirmTap(t, '再按一次刪除')) return; if (!W.confirm || u && u.prefs && u.prefs().glove || W.confirm('刪除「' + (F.t || '這一項') + '」？')) { const id2 = F.id; view = 'list'; F = null; commit(put(st, id2, { del: true }, ts)); o.toast('已刪除'); } }
      else if (a === 'pop-done') { commit(put(st, id, { v: true }, ts)); if (u && u.play) u.play('party'); o.toast('買到了！'); if (popIds.preview) { popIds = popIds.filter(x => x !== id); popIds.preview = true; updatePop(true); } else updatePop(); }
      else if (a === 'pop-close') closePop();
    }
    doc.addEventListener('click', ev => {
      const inShop = ev.target.closest && (ev.target.closest('#shop') || ev.target.closest('#shop-pop') || ev.target.closest('#banner') || ev.target.closest('#shop-tab'));
      if (ev.target.closest && ev.target.closest('#shop-view')) { $('shop-view').className = 'shop-view'; return; }
      if (inShop) onClick(ev);
    });
    doc.addEventListener('change', ev => {
      if (ev.target && ev.target.id === 'sf-file') onFile(ev);
      else if (ev.target && ev.target.id === 'sf-trip') { const p = (o.places() || [])[+ev.target.value]; if (p) { setLoc(p, 500, String(p.label).replace(/^\d+\/\d+\s+/, '').replace(/^🚉\s*/, '')); } }
    });
    doc.addEventListener('keydown', ev => { if (ev.key === 'Enter' && ev.target && ev.target.id === 'sf-pl') { ev.preventDefault(); find(); } });
    bindMapDrag();
    if (W.addEventListener) W.addEventListener('resize', () => { if (F && F.loc) drawMap(); });

    return {
      open, check, bannerHTML,
      sync: loud => runSync(!!loud),
      // 有沒有「有地點、還沒買」的項目，且這支手機要提醒 → 需要定位
      wantsGeo: () => mode !== 'off' && items(st).some(x => !x.v && x.lat != null),
      state: () => st
    };
  }

  return { RADII, distM, fmtDist, fmtR, snapR, radiusFromBox, norm, merge, same, put, items, pendingCount, nearby, track, parseNominatim, parseGsi, zFor, mpp, newId, REALERT_MS, attach };
});
