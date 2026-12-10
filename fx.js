/* fx.js — 日幣換算＋信用卡回饋。
   輸入日幣（含稅／未稅）→ 每張卡變成一枚圓形卡章，外圈是加碼額度計量圈（像精力圈），中間顯示扣除回饋後的台幣。
   - 點一下卡章＝這筆刷這張（記帳，下方出現「復原」）。
   - 長按半秒＝卡章浮起、翻面、放大成一張卡，看詳細金額與本期額度；點卡片外面，照原動畫縮回去。
   - 計量圈：所有有上限的加碼合計的剩餘額度；這筆會用掉的部分會閃爍預告。沒有上限的卡是滿圈＋∞。
   - 額度依每張卡的結帳日重算（設定裡填；沒填就用每月 1 號）。
   - 匯率：open.er-api.com，失敗改用 currency-api；可手動輸入。是市場中間價，實際以帳單為準。
   - 手續費（預設 1.5%）算進台幣總價；回饋以消費金額（不含手續費）計算。
   純函式在前（tests/fx.test.js），畫面在 attach。 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FX = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const RULES_AS_OF = '2026 年';
  // 預設卡片（2026 年權益）。bonus.when：always＝一直算；ask＝每筆自己勾。cap＝每期加碼回饋上限（台幣）。
  // short／c1／c2 是自己設計的卡章樣式（不是銀行標誌）。cycle＝結帳日（0＝沒填，用每月 1 號重算）。
  const DEFAULT_CARDS = [
    { id: 'jiho', name: '聯邦吉鶴卡', short: '吉鶴', c1: '#8e1b22', c2: '#d9534f', on: true, fee: 1.5, base: 2.5, cycle: 0, bonus: [
      { id: 'ap', name: 'Apple Pay 感應（需登錄，不含 QUICPay）', pct: 1.5, cap: 600, when: 'ask', tag: 'applepay', use: true },
      { id: 'bill', name: '前月帳單滿 3 萬', pct: 1, cap: 200, when: 'always', use: true }] },
    { id: 'dbs', name: '星展 eco 永續卡', short: 'eco', c1: '#14553f', c2: '#3fa37a', on: true, fee: 1.5, base: 1, cycle: 0, bonus: [
      { id: 'jp', name: '日本實體店（實體卡／Apple Pay）', pct: 4, cap: 600, when: 'always', use: true }] },
    { id: 'kuma', name: '玉山熊本熊雙幣卡', short: '熊本熊', c1: '#1d1d1f', c2: '#b8202f', on: true, fee: 1.5, base: 2.5, dual: true, cycle: 0, bonus: [
      { id: 'shop', name: '熊本熊指定日本商店（需登錄）', pct: 6, cap: 500, when: 'ask', tag: 'kuma', use: true }] },
    { id: 'richart', name: '台新 Richart 卡', short: 'Richart', c1: '#0b4f6c', c2: '#22a6b3', on: true, fee: 1.5, base: 3.3, cycle: 0, note: '要切「玩旅刷」、有設定台新帳戶自動扣繳才是 3.3%', bonus: [] },
    { id: 'jx', name: '玉山星宇世界卡', short: '星宇', c1: '#141b2d', c2: '#5a4a2a', on: true, fee: 1.5, base: 0, cycle: 0, miles: { per: 10, value: 0.4 }, bonus: [] }
  ];
  const TAGS = { applepay: '📱 這筆用 Apple Pay 感應', kuma: '🐻 熊本熊指定商店' };
  const COLOR_RE = /^#[0-9a-f]{6}$/i;

  const num = (v, d) => { const n = typeof v === 'number' ? v : parseFloat(v); return isFinite(n) ? n : d; };
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  function normCard(c) {
    if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !/^[a-z0-9]{1,16}$/.test(c.id)) return null;
    const def = DEFAULT_CARDS.find(d => d.id === c.id) || {};
    const o = { id: c.id, name: String(c.name || '').slice(0, 30) || '信用卡', short: String(c.short || def.short || c.name || '卡').slice(0, 8),
      c1: COLOR_RE.test(c.c1) ? c.c1 : (def.c1 || '#33444c'), c2: COLOR_RE.test(c.c2) ? c.c2 : (def.c2 || '#6b8791'),
      on: c.on !== false, fee: clamp(num(c.fee, 1.5), 0, 10), base: clamp(num(c.base, 0), 0, 30), dual: !!c.dual,
      cycle: Math.round(clamp(num(c.cycle, 0), 0, 31)), note: String(c.note || def.note || '').slice(0, 80), bonus: [] };
    if (c.miles && typeof c.miles === 'object') o.miles = { per: clamp(num(c.miles.per, 10), 1, 1000), value: clamp(num(c.miles.value, 0.4), 0, 5) };
    (Array.isArray(c.bonus) ? c.bonus : []).slice(0, 6).forEach(b => {
      if (!b || typeof b.id !== 'string' || !/^[a-z0-9]{1,16}$/.test(b.id)) return;
      o.bonus.push({ id: b.id, name: String(b.name || '').slice(0, 40), pct: clamp(num(b.pct, 0), 0, 50), cap: clamp(num(b.cap, 0), 0, 100000), when: b.when === 'ask' ? 'ask' : 'always', tag: TAGS[b.tag] ? b.tag : '', use: b.use !== false });
    });
    return o;
  }
  // 讀設定：壞的丟掉；舊設定沒有的新預設卡（例如 Richart）補進去
  function normCards(list) {
    const out = (Array.isArray(list) ? list : []).map(normCard).filter(Boolean);
    if (!out.length) return JSON.parse(JSON.stringify(DEFAULT_CARDS)).map(normCard);
    DEFAULT_CARDS.forEach((d, i) => { if (!out.some(c => c.id === d.id)) out.splice(Math.min(i, out.length), 0, normCard(JSON.parse(JSON.stringify(d)))); });
    return out;
  }
  function jpyPaid(amount, tax) { const a = Math.max(0, num(amount, 0)); return tax === 'ex10' ? Math.floor(a * 1.10) : tax === 'ex8' ? Math.floor(a * 1.08) : Math.round(a); }
  function refundJpy(amount, tax) { const a = Math.max(0, num(amount, 0)); if (tax === 'ex10' || tax === 'ex8') return a >= 5000 ? jpyPaid(a, tax) - Math.round(a) : 0; return 0; }

  /* ---- 結帳週期（台灣時間）---- */
  const TW = 8 * 3600e3;
  const dim = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const closeDay = (y, m, day) => Math.min(day, dim(y, m));
  // 本期開始的時間戳：結帳日 day 的隔天；day=0（沒填）＝每月 1 號
  function periodStart(now, day) {
    const t = new Date(now.getTime() + TW); let y = t.getUTCFullYear(), m = t.getUTCMonth(); const d = t.getUTCDate();
    if (!day) return Date.UTC(y, m, 1) - TW;
    if (d > closeDay(y, m, day)) return Date.UTC(y, m, closeDay(y, m, day) + 1) - TW;
    m -= 1; if (m < 0) { m = 11; y -= 1; }
    return Date.UTC(y, m, closeDay(y, m, day) + 1) - TW;
  }
  // 本期最後一天（台灣日期）
  function periodEnd(start, day) {
    let t = new Date(start + TW);
    for (let i = 0; i < 32; i++) {
      const y = t.getUTCFullYear(), m = t.getUTCMonth(), d = t.getUTCDate();
      if (day ? d === closeDay(y, m, day) : d === dim(y, m)) return Date.UTC(y, m, d) - TW;
      t = new Date(t.getTime() + 864e5);
    }
    return start;
  }
  const md = ts => { const t = new Date(ts + TW); return (t.getUTCMonth() + 1) + '/' + t.getUTCDate(); };
  const monthKey = d => { const j = new Date(d.getTime() + TW); return j.getUTCFullYear() + '-' + String(j.getUTCMonth() + 1).padStart(2, '0'); };
  // 本期每張卡每項加碼已拿到多少（台幣）。cards 給了就依各卡結帳日；沒給就用自然月。
  function usedCaps(log, now, cards) {
    const u = {}, starts = {};
    (cards || []).forEach(c => { starts[c.id] = periodStart(now, c.cycle); });
    const mStart = periodStart(now, 0);
    (log || []).forEach(e => {
      if (!e || !e.bonus || e.ts > now.getTime() + 60000) return;
      const s = starts[e.card] != null ? starts[e.card] : mStart; if (e.ts < s) return;
      Object.keys(e.bonus).forEach(k => { const key = e.card + '.' + k; u[key] = (u[key] || 0) + num(e.bonus[k], 0); });
    });
    return u;
  }
  /* 算一筆：o = {jpy, rate, myRate, tags, used} */
  function quote(card, o) {
    const jpy = Math.max(0, num(o.jpy, 0)), r = num(card.dual && o.myRate ? o.myRate : o.rate, 0);
    const spend = jpy * r, fee = spend * card.fee / 100, total = spend + fee;
    let rebate = spend * card.base / 100; const got = {}, capped = [];
    card.bonus.forEach(b => {
      if (!b.use || (b.when === 'ask' && !(o.tags && o.tags[b.tag]))) return;
      const want = spend * b.pct / 100, left = b.cap > 0 ? Math.max(0, b.cap - num(o.used && o.used[card.id + '.' + b.id], 0)) : Infinity;
      const g = Math.min(want, left); if (g < want - 0.005) capped.push(b.name);
      if (g > 0) { got[b.id] = g; rebate += g; }
    });
    let miles = 0, milesTwd = 0;
    if (card.miles) { miles = Math.floor(spend / card.miles.per); milesTwd = miles * card.miles.value; }
    const value = rebate + milesTwd;
    return { id: card.id, name: card.name, spend, fee, total, rebate, bonus: got, miles, milesTwd, net: total - value, pct: spend ? value / spend * 100 : 0, capped, dual: !!card.dual };
  }
  function quoteAll(cards, o) { return cards.filter(c => c.on).map(c => quote(c, o)).sort((a, b) => a.net - b.net); }
  /* 計量圈：有上限的加碼合計。回傳 {unlimited, total, left, use} — use 是這筆會用掉的加碼（預告） */
  function gauge(card, used, q) {
    const capped = card.bonus.filter(b => b.use && b.cap > 0);
    if (!capped.length) return { unlimited: true, total: 0, left: 0, use: 0 };
    let total = 0, left = 0, use = 0;
    capped.forEach(b => { total += b.cap; left += Math.max(0, b.cap - num(used[card.id + '.' + b.id], 0)); use += q && q.bonus[b.id] ? q.bonus[b.id] : 0; });
    return { unlimited: false, total, left, use: Math.min(use, left) };
  }
  const ntd = v => 'NT$ ' + Math.round(v).toLocaleString('en-US');
  const yen = v => '¥' + Math.round(v).toLocaleString('en-US');
  function parseRate(j) {
    if (j && j.rates && isFinite(j.rates.TWD)) return +j.rates.TWD;
    if (j && j.jpy && isFinite(j.jpy.twd)) return +j.jpy.twd;
    return null;
  }

  /* ---------- 畫面 ---------- */
  function attach(o) {
    // o: {doc, load, save, toast, fetch, now(), ux()}
    const doc = o.doc, W = doc.defaultView || {}, $ = id => doc.getElementById(id);
    let cards = normCards(o.load('hk.fxCards', null));
    let fx = o.load('hk.fxRate', null) || null;
    let my = o.load('hk.fxMy', null);
    let log = o.load('hk.fxLog', []) || [];
    const st = { amt: '', tax: 'in', tags: {}, showSet: false, showLog: false, fly: null, undo: null };
    const saveCards = () => o.save('hk.fxCards', cards);
    const reduce = () => { try { return W.matchMedia && W.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; } };

    async function refreshRate(loud) {
      if (fx && fx.manual && !loud) return;
      const srcs = ['https://open.er-api.com/v6/latest/JPY', 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/jpy.json'];
      for (const u of srcs) {
        try { const r = await o.fetch(u); if (!r.ok) continue; const v = parseRate(await r.json()); if (v && v > 0.05 && v < 1) { fx = { rate: v, at: o.now().getTime() }; o.save('hk.fxRate', fx); render(); if (loud) o.toast('匯率已更新'); return; } } catch (e) { /* 換下一個 */ }
      }
      if (loud) o.toast('抓不到匯率（沒網路？）可以手動輸入');
    }
    function isOpen() { return $('fx').className.indexOf('open') >= 0; }
    function open() { $('fx').className = 'sheet open'; render(); if (!fx || o.now().getTime() - fx.at > 3 * 3600e3) refreshRate(false); }
    function close() { closeFly(true); $('fx').className = 'sheet'; }

    function ctx() {
      const jpy = jpyPaid(st.amt, st.tax), used = usedCaps(log, o.now(), cards);
      const opt = { jpy, rate: fx ? fx.rate : 0, myRate: my || (fx && fx.rate), tags: st.tags, used };
      return { jpy, used, opt };
    }
    function rateLine() {
      if (!fx) return '<div class="notice warn">還沒有匯率。<button class="link" data-f="rate">重新抓</button>或<button class="link" data-f="setrate">手動輸入</button></div>';
      const t = new Date(fx.at), when = (t.getMonth() + 1) + '/' + t.getDate() + ' ' + String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
      return '<div class="fx-rate">1 日圓 ≈ <b>' + fx.rate.toFixed(4) + '</b> 台幣（' + (fx.manual ? '手動' : '市場中間價') + '・' + when + '）<button class="link" data-f="rate">更新</button><button class="link" data-f="setrate">手動</button></div>';
    }
    // 計量圈 SVG：底圈、剩餘（綠→黃→紅）、這筆預告（閃爍）
    function ringSVG(g) {
      const R = 46, C = 2 * Math.PI * R;
      if (g.unlimited) return '<svg class="fx-ring" viewBox="0 0 100 100" aria-hidden="true"><circle class="rg-bg" cx="50" cy="50" r="' + R + '"/><circle class="rg-left full" cx="50" cy="50" r="' + R + '"/></svg>';
      const fLeft = g.total ? g.left / g.total : 0, fUse = g.total ? g.use / g.total : 0, keep = Math.max(0, fLeft - fUse);
      const cls = fLeft > 0.5 ? 'ok' : fLeft > 0.2 ? 'mid' : 'low';
      const arc = (frac, off, c) => frac <= 0.0005 ? '' : '<circle class="' + c + '" cx="50" cy="50" r="' + R + '" stroke-dasharray="' + (frac * C).toFixed(2) + ' ' + C.toFixed(2) + '" stroke-dashoffset="' + (-off * C).toFixed(2) + '"/>';
      return '<svg class="fx-ring" viewBox="0 0 100 100" aria-hidden="true"><circle class="rg-bg" cx="50" cy="50" r="' + R + '"/>' + arc(keep, 0, 'rg-left ' + cls) + arc(fUse, keep, 'rg-use') + '</svg>';
    }
    function faceHTML(c, g, big) {
      return '<span class="fx-face" style="--c1:' + c.c1 + ';--c2:' + c.c2 + '">' + ringSVG(g) +
        '<span class="fx-disc"><b>' + esc(c.short) + '</b>' + (g.unlimited ? '<i class="fx-inf">∞</i>' : '<i>剩 ' + ntd(g.left).replace('NT$ ', '$') + '</i>') + '</span></span>';
    }
    function gridHTML() {
      const { jpy, used, opt } = ctx();
      const qs = {}; let best = null;
      if (jpy && fx) { quoteAll(cards, opt).forEach((q, i) => { qs[q.id] = q; if (i === 0) best = q.id; }); }
      let h = '';
      if (jpy && fx) {
        const ref = refundJpy(st.amt, st.tax);
        h += '<div class="fx-sum">實付 <b>' + yen(jpy) + '</b>' + (st.tax !== 'in' ? '<small>（未稅 ' + yen(st.amt) + ' ＋ 消費稅）</small>' : '') + '　約 <b>' + ntd(jpy * fx.rate) + '</b><small>（不含手續費）</small></div>';
        if (ref) h += '<div class="d-note">💡 退稅店、同店同日未稅滿 ¥5,000：出境可退約 ' + yen(ref) + '（≈ ' + ntd(ref * fx.rate) + '）。</div>';
        h += '<div class="d-note fx-hint">點一下＝刷這張並記下；<b>長按</b>＝看詳細額度。</div>';
      } else h += '<div class="d-note fx-hint">輸入金額後點一下卡章就是刷這張；不輸入也可以<b>長按</b>看各卡剩下的額度。</div>';
      const shown = cards.filter(c => c.on).slice().sort((a, b) => (qs[a.id] && qs[b.id]) ? qs[a.id].net - qs[b.id].net : 0);
      h += '<div class="fx-grid">' + shown.map(c => {
        const q = qs[c.id], g = gauge(c, used, q);
        return '<button class="fx-med' + (best === c.id ? ' best' : '') + '" data-f="pick" data-id="' + c.id + '" aria-label="' + esc(c.name) + '">' + faceHTML(c, g) +
          '<span class="fx-nm">' + esc(c.name.replace(/^(聯邦|星展|玉山|台新)\s?/, '')) + '</span>' +
          (q ? '<span class="fx-net">' + ntd(q.net) + '</span><span class="fx-pct">' + (best === c.id ? '最划算・' : '') + '實拿 ' + q.pct.toFixed(1) + '%</span>' : '') + '</button>';
      }).join('') + '</div>';
      return h;
    }
    function detailHTML(c) {
      const { jpy, used, opt } = ctx(), q = jpy && fx ? quote(c, opt) : null, g = gauge(c, used, q);
      const ps = periodStart(o.now(), c.cycle), pe = periodEnd(ps, c.cycle);
      let h = '<div class="fx-dc-top" style="--c1:' + c.c1 + ';--c2:' + c.c2 + '"><b>' + esc(c.name) + '</b><span>本期 ' + md(ps) + '–' + md(pe) + (c.cycle ? '' : '（沒設結帳日）') + '</span></div><div class="fx-dc-body">';
      if (q) {
        h += '<div class="fx-row"><span>這筆 ' + yen(jpy) + '</span><span></span></div>' +
          '<div class="fx-row"><span>台幣總價' + (q.dual ? '（扣日圓帳戶）' : '') + '</span><span>' + ntd(q.total) + '</span></div>' +
          '<div class="fx-row sub"><span>　含手續費 ' + c.fee + '%</span><span>' + ntd(q.fee) + '</span></div>' +
          (q.rebate ? '<div class="fx-row good"><span>回饋</span><span>− ' + ntd(q.rebate) + '</span></div>' : '') +
          (q.miles ? '<div class="fx-row good"><span>約 ' + q.miles.toLocaleString('en-US') + ' 哩</span><span>≈ − ' + ntd(q.milesTwd) + '</span></div>' : '') +
          '<div class="fx-row net"><span>扣除回饋</span><span>' + ntd(q.net) + '</span></div>';
      }
      h += '<div class="fx-dc-h">回饋規則與額度</div>';
      h += '<div class="fx-row"><span>一般回饋 ' + c.base + '%</span><span>無上限</span></div>';
      if (c.miles) h += '<div class="fx-row"><span>每 ' + c.miles.per + ' 元 1 哩（一哩算 ' + c.miles.value + ' 元）</span><span>無上限</span></div>';
      c.bonus.filter(b => b.use).forEach(b => {
        const u = num(used[c.id + '.' + b.id], 0), left = Math.max(0, b.cap - u), will = q && q.bonus[b.id] ? q.bonus[b.id] : 0;
        if (!b.cap) { h += '<div class="fx-row"><span>' + esc(b.name) + ' ＋' + b.pct + '%</span><span>無上限</span></div>'; return; }
        const f = b.cap ? left / b.cap : 0, fw = b.cap ? Math.min(will, left) / b.cap : 0;
        h += '<div class="fx-bn"><div class="fx-row"><span>' + esc(b.name) + ' ＋' + b.pct + '%</span><span>剩 ' + ntd(left) + ' / ' + ntd(b.cap) + '</span></div>' +
          '<div class="fx-bar"><i style="width:' + ((f - fw) * 100).toFixed(1) + '%"></i><em style="width:' + (fw * 100).toFixed(1) + '%"></em></div>' +
          '<div class="fx-row sub"><span>' + (left > 0 ? '大約還能刷 ' + ntd(left / (b.pct / 100)) : '本期加碼已用完') + '</span><span>' + (will ? '這筆用 ' + ntd(will) : (b.when === 'ask' && !(st.tags[b.tag]) ? '這筆沒勾' : '')) + '</span></div></div>';
      });
      if (!g.unlimited && !c.bonus.some(b => b.use && b.cap)) h += '';
      if (c.note) h += '<div class="d-note">' + esc(c.note) + '</div>';
      h += '</div>' + (q ? '<button class="big fx-dc-go" data-f="pickfly" data-id="' + c.id + '">刷這張</button>' : '') + '<div class="fx-dc-x">點卡片外面收回</div>';
      return h;
    }
    function logHTML() {
      if (!log.length) return '';
      const now = o.now().getTime(), recent = log.filter(e => now - e.ts < 40 * 864e5);
      const sumJ = recent.reduce((s, e) => s + e.jpy, 0), sumT = recent.reduce((s, e) => s + e.twd, 0);
      return '<button class="si-fold" data-f="tlog">' + (st.showLog ? '▾' : '▸') + ' 記下的消費（近 40 天 ' + recent.length + ' 筆・' + yen(sumJ) + '・約 ' + ntd(sumT) + '）</button>' +
        (st.showLog ? '<div class="fx-box"><ul class="fx-logl">' + log.slice().reverse().slice(0, 80).map(e => { const t = new Date(e.ts); return '<li><span>' + (t.getMonth() + 1) + '/' + t.getDate() + ' ' + yen(e.jpy) + '・' + esc(e.name) + '</span><button class="link" data-f="unlog" data-ts="' + e.ts + '">刪除</button></li>'; }).join('') + '</ul></div>' : '');
    }
    function setHTML() {
      if (!st.showSet) return '<button class="si-fold" data-f="tset">▸ ⚙ 卡片回饋設定（目前是 ' + RULES_AS_OF + '的權益）</button>';
      const inp = (path, v, w, step, ph) => '<input class="fx-in" type="number" inputmode="decimal" step="' + (step || 'any') + '" data-p="' + path + '" value="' + v + '"' + (ph ? ' placeholder="' + ph + '"' : '') + ' style="width:' + (w || 64) + 'px">';
      return '<button class="si-fold" data-f="tset">▾ ⚙ 卡片回饋設定（目前是 ' + RULES_AS_OF + '的權益）</button><div class="fx-box">' +
        '<div class="notice warn">這些數字是 ' + RULES_AS_OF + '的活動，很多到 12/31 截止。出發前請到各銀行網站確認 2027 年的規則，在這裡改。</div>' +
        cards.map((c, ci) => '<div class="fx-set"><label class="fx-on"><input type="checkbox" data-p="' + ci + '.on"' + (c.on ? ' checked' : '') + '> <b>' + esc(c.name) + '</b></label>' +
          '<div class="fx-sr">結帳日 每月 ' + inp(ci + '.cycle', c.cycle || '', 56, '1', '1') + ' 號（額度從隔天重算；空白＝每月 1 號）</div>' +
          '<div class="fx-sr">一般回饋 ' + inp(ci + '.base', c.base) + ' %　國外手續費 ' + inp(ci + '.fee', c.fee) + ' %</div>' +
          (c.miles ? '<div class="fx-sr">每 ' + inp(ci + '.miles.per', c.miles.per) + ' 元 1 哩，一哩算 ' + inp(ci + '.miles.value', c.miles.value, 64, '0.05') + ' 元</div>' : '') +
          (c.dual ? '<div class="fx-sr">你換日圓的匯率 <input class="fx-in" type="number" inputmode="decimal" step="any" data-p="my" value="' + (my || '') + '" placeholder="' + (fx ? fx.rate.toFixed(4) : '0.2') + '" style="width:90px">（空白＝用今天匯率）</div>' : '') +
          c.bonus.map((b, bi) => '<div class="fx-sr"><label><input type="checkbox" data-p="' + ci + '.bonus.' + bi + '.use"' + (b.use ? ' checked' : '') + '> ' + esc(b.name) + '</label><br>加碼 ' + inp(ci + '.bonus.' + bi + '.pct', b.pct) + ' %　每期上限 ' + inp(ci + '.bonus.' + bi + '.cap', b.cap, 80) + ' 元' + (b.when === 'ask' ? '<small>（每筆自己勾）</small>' : '') + '</div>').join('') +
          (c.note ? '<div class="fx-sr"><small>' + esc(c.note) + '</small></div>' : '') +
          '</div>').join('') +
        '<div class="row2"><button class="big sub" data-f="reset">還原預設</button></div>' +
        '<div class="d-note">星宇哩程的價值是估計：換亞洲線經濟艙一哩大約 0.3～0.5 元，換商務艙可能到 1 元以上。預設 0.4。</div></div>';
    }
    function render() {
      if (!isOpen()) return;
      const asks = []; cards.forEach(c => c.on && c.bonus.forEach(b => { if (b.use && b.when === 'ask' && asks.indexOf(b.tag) < 0) asks.push(b.tag); }));
      const tb = (k, label) => '<button class="chip' + (st.tax === k ? ' on' : '') + '" data-f="tax" data-v="' + k + '">' + label + '</button>';
      $('fx-res').innerHTML = gridHTML();
      $('fx-rate').innerHTML = rateLine();
      $('fx-tax').innerHTML = tb('in', '含稅（稅込）') + tb('ex10', '未稅＋10%') + tb('ex8', '未稅食品＋8%');
      $('fx-tags').innerHTML = asks.map(t => '<button class="chip' + (st.tags[t] ? ' on' : '') + '" data-f="tag" data-v="' + t + '">' + TAGS[t] + '</button>').join('');
      $('fx-more').innerHTML = logHTML() + setHTML();
      if (st.fly) { const b = $('fx-fly-back'); if (b) { const c = cards.find(x => x.id === st.fly.id); if (c) b.innerHTML = detailHTML(c); } }
    }
    function shell() {
      $('fx-in').innerHTML = '<div class="row2" style="justify-content:space-between;align-items:center"><b style="font-size:20px">💴 日幣換算</b><button class="big sub" data-f="close">關閉</button></div>' +
        '<div id="fx-rate"></div>' +
        '<div class="fx-amt"><span>¥</span><input id="fx-amt" type="text" inputmode="numeric" pattern="[0-9]*" placeholder="輸入日幣金額" autocomplete="off"><button class="fx-clr" data-f="clr" aria-label="清除">✕</button></div>' +
        '<div class="row2" id="fx-tax"></div><div class="row2" id="fx-tags"></div><div id="fx-res"></div><div id="fx-more"></div>' +
        '<div class="d-note" style="margin-top:12px">匯率是市場中間價，刷卡實際匯率可能差一點點；回饋依你設定的規則估算，實際以銀行帳單為準。</div>';
    }

    /* ---- 刷這張（記帳）＋復原 ---- */
    function pick(id) {
      const c = cards.find(x => x.id === id), { jpy, opt } = ctx();
      if (!c) return;
      if (!jpy) { o.toast('先輸入金額；長按可以看額度'); return; }
      if (!fx) { o.toast('還沒有匯率'); return; }
      const q = quote(c, opt), e = { ts: o.now().getTime(), card: c.id, name: c.name, jpy, twd: Math.round(q.total), bonus: q.bonus };
      log.push(e); if (log.length > 800) log = log.slice(-800);
      o.save('hk.fxLog', log);
      const u = o.ux(); if (u && u.play) u.play('done');
      showUndo(e, c); render();
    }
    function showUndo(e, c) {
      W.clearTimeout(st.undoT); st.undo = e;
      const bar = $('fx-undo');
      bar.innerHTML = '<span>已記下 ' + yen(e.jpy) + '・刷' + esc(c.short) + '（' + ntd(e.twd) + '）</span><button data-f="undo">復原</button>';
      bar.className = 'fx-undo show';
      st.undoT = W.setTimeout(() => { bar.className = 'fx-undo'; st.undo = null; }, 6000);
    }
    function undo() {
      if (!st.undo) return; const ts = st.undo.ts;
      log = log.filter(x => x.ts !== ts); o.save('hk.fxLog', log); st.undo = null;
      $('fx-undo').className = 'fx-undo'; const u = o.ux(); if (u && u.play) u.play('undo'); o.toast('已復原'); render();
    }

    /* ---- 長按：浮起、翻面、放大；點外面照原路縮回 ---- */
    function openFly(id, from) {
      const c = cards.find(x => x.id === id); if (!c || st.fly) return;
      const ov = $('fx-fly'), r = (from.querySelector('.fx-face') || from).getBoundingClientRect();
      const { used, opt, jpy } = ctx(), g = gauge(c, used, jpy && fx ? quote(c, opt) : null);
      ov.innerHTML = '<div class="fx-flip" id="fx-flip"><div class="fx-side front">' + faceHTML(c, g) + '</div><div class="fx-side back" id="fx-fly-back">' + detailHTML(c) + '</div></div>';
      ov.className = 'fx-fly open';
      const fl = $('fx-flip'), fw = fl.offsetWidth, fh = fl.offsetHeight;
      const vw = W.innerWidth, vh = W.innerHeight, cx = vw / 2, cy = vh / 2;
      fl.style.left = (cx - fw / 2) + 'px'; fl.style.top = Math.max(8, cy - fh / 2) + 'px';
      const ff = fl.querySelector('.front .fx-face'); if (ff) { ff.style.width = ff.style.height = fw + 'px'; ff.style.fontSize = (fw * 12 / 76) + 'px'; }
      const cyF = Math.max(8, cy - fh / 2) + fh / 2;
      const s = r.width / fw, dx = r.left + r.width / 2 - cx, dy = r.top + r.height / 2 - cyF;
      st.fly = { id, from, cy: cyF, start: 'translate(' + dx + 'px,' + dy + 'px) scale(' + s + ')' };
      from.classList.add('lifted');
      fl.style.transition = 'none'; fl.style.transform = st.fly.start;
      fl.getBoundingClientRect();
      W.requestAnimationFrame(() => {
        fl.style.transition = reduce() ? 'transform .01s' : '';
        fl.style.transform = 'translate(0,0) scale(1) rotateY(180deg)';
        ov.classList.add('dim');
      });
      const u = o.ux(); if (u && u.play) u.play('tick');
    }
    function closeFly(instant) {
      if (!st.fly) return;
      const f = st.fly, ov = $('fx-fly'), fl = $('fx-flip');
      st.fly = null; ov.classList.remove('dim');
      const done = () => { ov.className = 'fx-fly'; ov.innerHTML = ''; if (f.from) f.from.classList.remove('lifted'); };
      if (instant || reduce() || !fl) { done(); return; }
      // 縮回去時用目前的卡章位置（畫面可能重畫過）
      const cur = doc.querySelector('.fx-med[data-id="' + f.id + '"]');
      if (cur && cur !== f.from) { f.from.classList.remove('lifted'); f.from = cur; cur.classList.add('lifted'); }
      const r = (f.from.querySelector('.fx-face') || f.from).getBoundingClientRect(), s = r.width / fl.offsetWidth;
      const dx = r.left + r.width / 2 - W.innerWidth / 2, dy = r.top + r.height / 2 - f.cy;
      fl.style.transition = '';
      fl.style.transform = 'translate(' + dx + 'px,' + dy + 'px) scale(' + s + ') rotateY(0deg)';
      let ended = false; const fin = () => { if (ended) return; ended = true; done(); };
      fl.addEventListener('transitionend', fin, { once: true }); W.setTimeout(fin, 900);
    }
    // 長按判定（半秒）；移動超過 10px 取消；觸發長按後吃掉接下來的 click
    let press = null, swallow = false;
    doc.addEventListener('pointerdown', ev => {
      const m = ev.target.closest && ev.target.closest('.fx-med'); if (!m || st.fly) return;
      press = { m, x: ev.clientX, y: ev.clientY, t: W.setTimeout(() => { press = null; swallow = true; m.classList.remove('pressing'); openFly(m.getAttribute('data-id'), m); }, 500) };
      m.classList.add('pressing');
    });
    const cancelPress = () => { if (press) { W.clearTimeout(press.t); press.m.classList.remove('pressing'); press = null; } };
    doc.addEventListener('pointermove', ev => { if (press && Math.hypot(ev.clientX - press.x, ev.clientY - press.y) > 10) cancelPress(); });
    doc.addEventListener('pointerup', () => { cancelPress(); if (swallow) W.setTimeout(() => { swallow = false; }, 350); });
    doc.addEventListener('pointercancel', cancelPress);
    doc.addEventListener('contextmenu', ev => { if (ev.target.closest && ev.target.closest('.fx-med')) ev.preventDefault(); });

    function setPath(p, raw, isCheck) {
      if (p === 'my') { const v = parseFloat(raw); my = isFinite(v) && v > 0.05 && v < 1 ? v : null; o.save('hk.fxMy', my); return; }
      const ks = p.split('.'); let t = cards;
      for (let i = 0; i < ks.length - 1; i++) t = t[ks[i]];
      const k = ks[ks.length - 1];
      if (isCheck) t[k] = !!raw; else { const v = parseFloat(raw); t[k] = isFinite(v) ? v : (k === 'cycle' ? 0 : t[k]); }
      cards = normCards(cards); saveCards();
    }
    function onClick(ev) {
      if (swallow) { swallow = false; ev.preventDefault(); return; }
      // 放大中：點卡片外面＝收回；點卡片裡的按鈕照常
      if (st.fly) {
        const inCard = ev.target.closest && ev.target.closest('#fx-flip');
        const go = ev.target.closest && ev.target.closest('[data-f="pickfly"]');
        if (go) { const id = go.getAttribute('data-id'); closeFly(); pick(id); return; }
        if (!inCard) closeFly();
        return;
      }
      const t = ev.target.closest && ev.target.closest('[data-f]'); if (!t) return;
      const a = t.getAttribute('data-f'), v = t.getAttribute('data-v');
      if (a === 'open') open();
      else if (a === 'close') close();
      else if (a === 'pick') pick(t.getAttribute('data-id'));
      else if (a === 'undo') undo();
      else if (a === 'tax') { st.tax = v; render(); }
      else if (a === 'tag') { st.tags[v] = !st.tags[v]; render(); }
      else if (a === 'clr') { st.amt = ''; $('fx-amt').value = ''; render(); $('fx-amt').focus(); }
      else if (a === 'rate') refreshRate(true);
      else if (a === 'setrate') {
        const s = W.prompt ? W.prompt('1 日圓等於多少台幣？（例如 0.2050）', fx ? fx.rate.toFixed(4) : '') : null;
        const r = parseFloat(s); if (isFinite(r) && r > 0.05 && r < 1) { fx = { rate: r, at: o.now().getTime(), manual: true }; o.save('hk.fxRate', fx); render(); }
      }
      else if (a === 'unlog') { const ts = +t.getAttribute('data-ts'); log = log.filter(e => e.ts !== ts); o.save('hk.fxLog', log); render(); }
      else if (a === 'tlog') { st.showLog = !st.showLog; render(); }
      else if (a === 'tset') { st.showSet = !st.showSet; render(); }
      else if (a === 'reset') { cards = normCards(null); saveCards(); render(); o.toast('已還原預設'); }
    }
    doc.addEventListener('click', ev => {
      if (st.fly || (ev.target.closest && (ev.target.closest('#fx') || ev.target.closest('#fx-tab') || ev.target.closest('#fx-undo')))) onClick(ev);
      else if (swallow) swallow = false;
    }, true);
    doc.addEventListener('input', ev => {
      if (ev.target && ev.target.id === 'fx-amt') { const clean = ev.target.value.replace(/[^\d.]/g, ''); if (clean !== ev.target.value) ev.target.value = clean; st.amt = clean; render(); }
    });
    doc.addEventListener('change', ev => {
      const p = ev.target && ev.target.getAttribute && ev.target.getAttribute('data-p'); if (!p || !ev.target.closest('#fx')) return;
      setPath(p, ev.target.type === 'checkbox' ? ev.target.checked : ev.target.value, ev.target.type === 'checkbox'); render();
    });
    doc.addEventListener('keydown', ev => { if (ev.key === 'Escape' && st.fly) closeFly(); });
    shell();
    return { open, refreshRate };
  }

  return { DEFAULT_CARDS, normCards, jpyPaid, refundJpy, periodStart, periodEnd, usedCaps, quote, quoteAll, gauge, parseRate, monthKey, attach };
});
