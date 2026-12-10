/* fx.js — 日幣換算＋信用卡回饋：輸入日幣（含稅／未稅），列出每張卡的台幣總價、回饋、實付，標出最划算的。
   - 匯率：open.er-api.com（每天更新），失敗改用 jsDelivr 上的 currency-api；都失敗就用上次的或手動輸入。
     刷卡實際用的是卡組織匯率，跟這個中間價通常差不到 1%，所以結果是「估算」。
   - 國外交易手續費（預設 1.5%）算進台幣總價；回饋以消費金額（不含手續費）計算。
   - 卡片規則可在畫面上改，存在這支手機；預設值是 2026 年的權益，2027 年新規則公布後要自己更新。
   - 有上限的加碼回饋，用「記下這筆」累計當月已拿到多少，超過就只算基本回饋。
   純函式在前（tests/fx.test.js），畫面接線在 attach。 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FX = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const RULES_AS_OF = '2026 年';
  // 預設卡片（2026 年權益）。bonus.when：always＝一直算（可在設定關掉）；ask＝每筆自己勾（例如這筆有用 Apple Pay）。cap＝每月加碼回饋上限（台幣）。
  const DEFAULT_CARDS = [
    { id: 'jiho', name: '聯邦吉鶴卡', on: true, fee: 1.5, base: 2.5, bonus: [
      { id: 'ap', name: 'Apple Pay 感應（需登錄，不含 QUICPay）', pct: 1.5, cap: 600, when: 'ask', tag: 'applepay', use: true },
      { id: 'bill', name: '前月帳單滿 3 萬', pct: 1, cap: 200, when: 'always', use: true }] },
    { id: 'dbs', name: '星展 eco 永續卡', on: true, fee: 1.5, base: 1, bonus: [
      { id: 'jp', name: '日本實體店（實體卡／Apple Pay）', pct: 4, cap: 600, when: 'always', use: true }] },
    { id: 'kuma', name: '玉山熊本熊雙幣卡', on: true, fee: 1.5, base: 2.5, dual: true, bonus: [
      { id: 'shop', name: '熊本熊指定日本商店（需登錄）', pct: 6, cap: 500, when: 'ask', tag: 'kuma', use: true }] },
    { id: 'jx', name: '玉山星宇世界卡', on: true, fee: 1.5, base: 0, miles: { per: 10, value: 0.4 }, bonus: [] }
  ];
  const TAGS = { applepay: '📱 這筆用 Apple Pay 感應', kuma: '🐻 熊本熊指定商店' };

  const num = (v, d) => { const n = typeof v === 'number' ? v : parseFloat(v); return isFinite(n) ? n : d; };
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  function normCard(c) {
    if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !/^[a-z0-9]{1,16}$/.test(c.id)) return null;
    const o = { id: c.id, name: String(c.name || '').slice(0, 30) || '信用卡', on: c.on !== false, fee: clamp(num(c.fee, 1.5), 0, 10), base: clamp(num(c.base, 0), 0, 30), dual: !!c.dual, bonus: [] };
    if (c.miles && typeof c.miles === 'object') o.miles = { per: clamp(num(c.miles.per, 10), 1, 1000), value: clamp(num(c.miles.value, 0.4), 0, 5) };
    (Array.isArray(c.bonus) ? c.bonus : []).slice(0, 6).forEach(b => {
      if (!b || typeof b.id !== 'string' || !/^[a-z0-9]{1,16}$/.test(b.id)) return;
      o.bonus.push({ id: b.id, name: String(b.name || '').slice(0, 40), pct: clamp(num(b.pct, 0), 0, 50), cap: clamp(num(b.cap, 0), 0, 100000), when: b.when === 'ask' ? 'ask' : 'always', tag: TAGS[b.tag] ? b.tag : '', use: b.use !== false });
    });
    return o;
  }
  function normCards(list) { const out = (Array.isArray(list) ? list : []).map(normCard).filter(Boolean); return out.length ? out : JSON.parse(JSON.stringify(DEFAULT_CARDS)); }
  // 日幣實付：含稅＝照輸入；未稅加 10% 或 8%（日本收銀一般捨去小數）
  function jpyPaid(amount, tax) { const a = Math.max(0, num(amount, 0)); return tax === 'ex10' ? Math.floor(a * 1.10) : tax === 'ex8' ? Math.floor(a * 1.08) : Math.round(a); }
  // 免稅新制（2026/11 起先付後退）：同店同日未稅滿 5,000 日圓，出境可退的消費稅
  function refundJpy(amount, tax) { const a = Math.max(0, num(amount, 0)); if (tax === 'ex10' || tax === 'ex8') return a >= 5000 ? jpyPaid(a, tax) - Math.round(a) : 0; return 0; }
  const monthKey = d => { const j = new Date(d.getTime() + 9 * 3600e3); return j.getUTCFullYear() + '-' + String(j.getUTCMonth() + 1).padStart(2, '0'); };
  // 這個月每張卡每項加碼已經拿到多少（台幣）
  function usedCaps(log, now) {
    const mk = monthKey(now), u = {};
    (log || []).forEach(e => { if (!e || monthKey(new Date(e.ts)) !== mk || !e.bonus) return; Object.keys(e.bonus).forEach(k => { const key = e.card + '.' + k; u[key] = (u[key] || 0) + num(e.bonus[k], 0); }); });
    return u;
  }
  /* 算一筆：o = {jpy, rate（台幣/日圓）, myRate（雙幣卡用：自己換日圓的匯率）, tags:{applepay:true}, used: usedCaps 結果} */
  function quote(card, o) {
    const jpy = Math.max(0, num(o.jpy, 0)), r = num(card.dual && o.myRate ? o.myRate : o.rate, 0);
    const spend = jpy * r;                                   // 消費金額（台幣）
    const fee = spend * card.fee / 100;
    const total = spend + fee;
    let rebate = spend * card.base / 100; const got = {}; const capped = [];
    card.bonus.forEach(b => {
      if (!b.use || (b.when === 'ask' && !(o.tags && o.tags[b.tag]))) return;
      const want = spend * b.pct / 100, left = b.cap > 0 ? Math.max(0, b.cap - num(o.used && o.used[card.id + '.' + b.id], 0)) : Infinity;
      const g = Math.min(want, left); if (g < want) capped.push(b.name);
      if (g > 0) { got[b.id] = g; rebate += g; }
    });
    let miles = 0, milesTwd = 0;
    if (card.miles) { miles = Math.floor(spend / card.miles.per); milesTwd = miles * card.miles.value; }
    const value = rebate + milesTwd;
    return { id: card.id, name: card.name, spend, fee, total, rebate, bonus: got, miles, milesTwd, net: total - value, pct: spend ? value / spend * 100 : 0, capped, dual: !!card.dual };
  }
  function quoteAll(cards, o) { return cards.filter(c => c.on).map(c => quote(c, o)).sort((a, b) => a.net - b.net); }
  const ntd = v => 'NT$ ' + Math.round(v).toLocaleString('en-US');
  const yen = v => '¥' + Math.round(v).toLocaleString('en-US');
  function parseRate(j) {
    if (j && j.rates && isFinite(j.rates.TWD)) return +j.rates.TWD;          // open.er-api.com
    if (j && j.jpy && isFinite(j.jpy.twd)) return +j.jpy.twd;                // currency-api
    return null;
  }

  /* ---------- 畫面 ---------- */
  function attach(o) {
    // o: {doc, load, save, toast, fetch, now(), ux()}
    const doc = o.doc, $ = id => doc.getElementById(id);
    let cards = normCards(o.load('hk.fxCards', null));
    let fx = o.load('hk.fxRate', null) || null;            // {rate, at, src, manual}
    let my = o.load('hk.fxMy', null);                       // 自己換日圓的匯率（雙幣卡）
    let log = o.load('hk.fxLog', []) || [];
    let st = { amt: '', tax: 'in', tags: {}, showSet: false, showLog: false };
    const saveCards = () => o.save('hk.fxCards', cards);

    async function refreshRate(loud) {
      if (fx && fx.manual && !loud) return;
      const srcs = [['https://open.er-api.com/v6/latest/JPY', 'open.er-api.com'], ['https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/jpy.json', 'currency-api']];
      for (const [u, name] of srcs) {
        try { const r = await o.fetch(u); if (!r.ok) continue; const v = parseRate(await r.json()); if (v && v > 0.05 && v < 1) { fx = { rate: v, at: o.now().getTime(), src: name }; o.save('hk.fxRate', fx); render(); if (loud) o.toast('匯率已更新'); return; } } catch (e) { /* 換下一個 */ }
      }
      if (loud) o.toast('抓不到匯率（沒網路？）可以手動輸入');
    }
    function isOpen() { return $('fx').className.indexOf('open') >= 0; }
    function open() { $('fx').className = 'sheet open'; render(); const a = $('fx-amt'); if (a) a.focus(); if (!fx || o.now().getTime() - fx.at > 3 * 3600e3) refreshRate(false); }
    function close() { $('fx').className = 'sheet'; }

    function rateLine() {
      if (!fx) return '<div class="notice warn">還沒有匯率。<button class="link" data-f="rate">重新抓</button>或<button class="link" data-f="setrate">手動輸入</button></div>';
      const t = new Date(fx.at), when = (t.getMonth() + 1) + '/' + t.getDate() + ' ' + String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
      return '<div class="fx-rate">1 日圓 ≈ <b>' + fx.rate.toFixed(4) + '</b> 台幣（' + (fx.manual ? '手動' : '市場中間價') + '・' + when + '）<button class="link" data-f="rate">更新</button><button class="link" data-f="setrate">手動</button></div>';
    }
    function resultsHTML() {
      const jpy = jpyPaid(st.amt, st.tax);
      if (!jpy) return '<div class="d-note" style="margin-top:10px">輸入金額就會列出每張卡的台幣價格。</div>';
      if (!fx) return '';
      const used = usedCaps(log, o.now()), list = quoteAll(cards, { jpy, rate: fx.rate, myRate: my || fx.rate, tags: st.tags, used });
      const ref = refundJpy(st.amt, st.tax);
      let h = '<div class="fx-sum">實付 <b>' + yen(jpy) + '</b>' + (st.tax !== 'in' ? '<small>（未稅 ' + yen(st.amt) + ' ＋ 消費稅）</small>' : '') + '<br>約 <b>' + ntd(jpy * fx.rate) + '</b><small>（不含手續費）</small></div>';
      if (ref) h += '<div class="d-note">💡 如果是退稅店、同店同日未稅滿 ¥5,000：出境時可退約 ' + yen(ref) + '（≈ ' + ntd(ref * fx.rate) + '）。</div>';
      h += '<ul class="fx-list">' + list.map((q, i) => '<li class="fx-c' + (i === 0 ? ' best' : '') + '">' +
        '<div class="fx-h"><b>' + esc(q.name) + '</b>' + (i === 0 ? '<span class="fx-best">最划算</span>' : '') + '</div>' +
        '<div class="fx-row"><span>台幣總價' + (q.dual ? '（扣日圓帳戶）' : '') + '</span><span>' + ntd(q.total) + '</span></div>' +
        (q.rebate ? '<div class="fx-row good"><span>回饋</span><span>− ' + ntd(q.rebate) + '</span></div>' : '') +
        (q.miles ? '<div class="fx-row good"><span>約 ' + q.miles.toLocaleString('en-US') + ' 哩</span><span>≈ − ' + ntd(q.milesTwd) + '</span></div>' : '') +
        '<div class="fx-row net"><span>扣除回饋</span><span>' + ntd(q.net) + '</span></div>' +
        '<div class="fx-foot">實拿 ' + q.pct.toFixed(1) + '%（手續費 ' + ntd(q.fee) + '）' + (q.capped.length ? '・<span class="warn">' + esc(q.capped.join('、')) + ' 已到上限</span>' : '') + '</div>' +
        '<button class="big sub fx-log" data-f="log" data-id="' + q.id + '">記下這筆（刷' + esc(q.name.replace(/^(聯邦|星展|玉山)/, '')) + '）</button></li>').join('') + '</ul>';
      return h;
    }
    function logHTML() {
      const mk = monthKey(o.now()), mine = log.filter(e => monthKey(new Date(e.ts)) === mk);
      if (!log.length) return '';
      const used = usedCaps(log, o.now());
      const capLines = cards.filter(c => c.on).map(c => c.bonus.filter(b => b.cap > 0).map(b => { const u = used[c.id + '.' + b.id] || 0; return '<div class="fx-row"><span>' + esc(c.name.replace(/^(聯邦|星展|玉山)/, '')) + '・' + esc(b.name.replace(/（.*）/, '')) + '</span><span>' + ntd(u) + ' / ' + ntd(b.cap) + '</span></div>'; }).join('')).join('');
      const sumJ = mine.reduce((s, e) => s + e.jpy, 0), sumT = mine.reduce((s, e) => s + e.twd, 0);
      return '<button class="si-fold" data-f="tlog">' + (st.showLog ? '▾' : '▸') + ' 這個月記下的消費（' + mine.length + ' 筆・' + yen(sumJ) + '・約 ' + ntd(sumT) + '）</button>' +
        (st.showLog ? '<div class="fx-box">' + (capLines ? '<div class="d-note">加碼回饋已用額度（每月）</div>' + capLines : '') +
          '<ul class="fx-logl">' + log.slice().reverse().slice(0, 60).map(e => { const t = new Date(e.ts); return '<li><span>' + (t.getMonth() + 1) + '/' + t.getDate() + ' ' + yen(e.jpy) + '・' + esc(e.name) + '</span><button class="link" data-f="unlog" data-ts="' + e.ts + '">刪除</button></li>'; }).join('') + '</ul></div>' : '');
    }
    function setHTML() {
      if (!st.showSet) return '<button class="si-fold" data-f="tset">▸ ⚙ 卡片回饋設定（目前是 ' + RULES_AS_OF + '的權益）</button>';
      const inp = (path, v, w, step) => '<input class="fx-in" type="number" inputmode="decimal" step="' + (step || 'any') + '" data-p="' + path + '" value="' + v + '" style="width:' + (w || 64) + 'px">';
      return '<button class="si-fold" data-f="tset">▾ ⚙ 卡片回饋設定（目前是 ' + RULES_AS_OF + '的權益）</button><div class="fx-box">' +
        '<div class="notice warn">這些數字是 ' + RULES_AS_OF + '的活動，多數到 12/31 截止。出發前請到各銀行網站確認 2027 年的規則，在這裡改。</div>' +
        cards.map((c, ci) => '<div class="fx-set"><label class="fx-on"><input type="checkbox" data-p="' + ci + '.on"' + (c.on ? ' checked' : '') + '> <b>' + esc(c.name) + '</b></label>' +
          '<div class="fx-sr">一般回饋 ' + inp(ci + '.base', c.base) + ' %　國外手續費 ' + inp(ci + '.fee', c.fee) + ' %</div>' +
          (c.miles ? '<div class="fx-sr">每 ' + inp(ci + '.miles.per', c.miles.per) + ' 元 1 哩，一哩算 ' + inp(ci + '.miles.value', c.miles.value, 64, '0.05') + ' 元</div>' : '') +
          (c.dual ? '<div class="fx-sr">你換日圓的匯率 ' + '<input class="fx-in" type="number" inputmode="decimal" step="any" data-p="my" value="' + (my || '') + '" placeholder="' + (fx ? fx.rate.toFixed(4) : '0.2') + '" style="width:90px">（空白＝用今天匯率）</div>' : '') +
          c.bonus.map((b, bi) => '<div class="fx-sr"><label><input type="checkbox" data-p="' + ci + '.bonus.' + bi + '.use"' + (b.use ? ' checked' : '') + '> ' + esc(b.name) + '</label><br>加碼 ' + inp(ci + '.bonus.' + bi + '.pct', b.pct) + ' %　每月上限 ' + inp(ci + '.bonus.' + bi + '.cap', b.cap, 80) + ' 元' + (b.when === 'ask' ? '<small>（每筆自己勾）</small>' : '') + '</div>').join('') +
          '</div>').join('') +
        '<div class="row2"><button class="big sub" data-f="reset">還原預設</button></div>' +
        '<div class="d-note">星宇哩程的價值是估計：拿來換亞洲經濟艙，一哩大約值 0.3～0.5 元；換商務艙可能到 1 元以上。預設 0.4。</div></div>';
    }
    function render() {
      if (!isOpen()) return;
      const asks = []; cards.forEach(c => c.on && c.bonus.forEach(b => { if (b.use && b.when === 'ask' && asks.indexOf(b.tag) < 0) asks.push(b.tag); }));
      const tb = (k, label) => '<button class="chip' + (st.tax === k ? ' on' : '') + '" data-f="tax" data-v="' + k + '">' + label + '</button>';
      const keepFocus = doc.activeElement && doc.activeElement.id === 'fx-amt';
      $('fx-res').innerHTML = resultsHTML();
      $('fx-rate').innerHTML = rateLine();
      $('fx-tax').innerHTML = tb('in', '含稅（稅込）') + tb('ex10', '未稅＋10%') + tb('ex8', '未稅食品＋8%');
      $('fx-tags').innerHTML = asks.map(t => '<button class="chip' + (st.tags[t] ? ' on' : '') + '" data-f="tag" data-v="' + t + '">' + TAGS[t] + '</button>').join('');
      $('fx-more').innerHTML = logHTML() + setHTML();
      if (keepFocus) $('fx-amt').focus();
    }
    function shell() {
      $('fx-in').innerHTML = '<div class="row2" style="justify-content:space-between;align-items:center"><b style="font-size:20px">💴 日幣換算</b><button class="big sub" data-f="close">關閉</button></div>' +
        '<div id="fx-rate"></div>' +
        '<div class="fx-amt"><span>¥</span><input id="fx-amt" type="text" inputmode="numeric" pattern="[0-9]*" placeholder="輸入日幣金額" autocomplete="off"><button class="fx-clr" data-f="clr" aria-label="清除">✕</button></div>' +
        '<div class="row2" id="fx-tax"></div><div class="row2" id="fx-tags"></div><div id="fx-res"></div><div id="fx-more"></div>' +
        '<div class="d-note" style="margin-top:12px">匯率是市場中間價，刷卡實際匯率可能差一點點；回饋依你設定的規則估算，實際以銀行帳單為準。</div>';
    }
    function setPath(p, raw, isCheck) {
      if (p === 'my') { const v = parseFloat(raw); my = isFinite(v) && v > 0.05 && v < 1 ? v : null; o.save('hk.fxMy', my); return; }
      const ks = p.split('.'); let t = cards;
      for (let i = 0; i < ks.length - 1; i++) t = t[ks[i]];
      const k = ks[ks.length - 1];
      if (isCheck) t[k] = !!raw; else { const v = parseFloat(raw); if (isFinite(v)) t[k] = v; }
      cards = normCards(cards); saveCards();
    }
    function onClick(ev) {
      const t = ev.target.closest && ev.target.closest('[data-f]'); if (!t) return;
      const a = t.getAttribute('data-f'), v = t.getAttribute('data-v'), u = o.ux();
      if (a === 'open') open();
      else if (a === 'close') close();
      else if (a === 'tax') { st.tax = v; render(); }
      else if (a === 'tag') { st.tags[v] = !st.tags[v]; render(); }
      else if (a === 'clr') { st.amt = ''; $('fx-amt').value = ''; render(); $('fx-amt').focus(); }
      else if (a === 'rate') refreshRate(true);
      else if (a === 'setrate') {
        const s = (doc.defaultView && doc.defaultView.prompt) ? doc.defaultView.prompt('1 日圓等於多少台幣？（例如 0.2050）', fx ? fx.rate.toFixed(4) : '') : null;
        const r = parseFloat(s); if (isFinite(r) && r > 0.05 && r < 1) { fx = { rate: r, at: o.now().getTime(), src: 'manual', manual: true }; o.save('hk.fxRate', fx); render(); }
      }
      else if (a === 'log') {
        const c = cards.find(x => x.id === t.getAttribute('data-id')), jpy = jpyPaid(st.amt, st.tax); if (!c || !jpy || !fx) return;
        const q = quote(c, { jpy, rate: fx.rate, myRate: my || fx.rate, tags: st.tags, used: usedCaps(log, o.now()) });
        log.push({ ts: o.now().getTime(), card: c.id, name: c.name, jpy, twd: Math.round(q.total), bonus: q.bonus });
        if (log.length > 500) log = log.slice(-500);
        o.save('hk.fxLog', log); if (u && u.play) u.play('done'); o.toast('已記下：' + yen(jpy) + '・' + c.name); render();
      }
      else if (a === 'unlog') { const ts = +t.getAttribute('data-ts'); log = log.filter(e => e.ts !== ts); o.save('hk.fxLog', log); render(); }
      else if (a === 'tlog') { st.showLog = !st.showLog; render(); }
      else if (a === 'tset') { st.showSet = !st.showSet; render(); }
      else if (a === 'reset') { cards = normCards(null); saveCards(); render(); o.toast('已還原預設'); }
    }
    doc.addEventListener('click', ev => { if (ev.target.closest && (ev.target.closest('#fx') || ev.target.closest('#fx-tab'))) onClick(ev); });
    doc.addEventListener('input', ev => {
      if (ev.target && ev.target.id === 'fx-amt') { const clean = ev.target.value.replace(/[^\d.]/g, ''); if (clean !== ev.target.value) ev.target.value = clean; st.amt = clean; render(); }
    });
    doc.addEventListener('change', ev => {
      const p = ev.target && ev.target.getAttribute && ev.target.getAttribute('data-p'); if (!p || !ev.target.closest('#fx')) return;
      setPath(p, ev.target.type === 'checkbox' ? ev.target.checked : ev.target.value, ev.target.type === 'checkbox'); render();
    });
    shell();
    return { open, refreshRate };
  }

  return { DEFAULT_CARDS, normCards, jpyPaid, refundJpy, usedCaps, quote, quoteAll, parseRate, monthKey, attach };
});
