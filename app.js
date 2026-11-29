/* app.js — 介面與互動。時間計算全部在 engine.js。 */
(function (root) {
  'use strict';
  const E = root.Engine;
  const doc = root.document;
  const $ = id => doc.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const md = d => { const p = d.split('-'); return Number(p[1]) + '/' + Number(p[2]); };

  const STATUS = {
    confirmed: ['已確定', 'st-ok'], tentative: ['暫定', 'st-tent'], candidate: ['候選', 'st-cand'],
    pending: ['待確認', 'st-pend'], backup: ['備案', 'st-back']
  };
  const KIND = { fixed: '固定', flex: '可調整', move: '移動', wait: '候車／緩衝' };
  const STATE_LABEL = { green: '進度正常', yellow: '有點緊', red: '再待就會錯過' };

  // Branch-only safety gate. Remove after review, before production deployment.
  const PREVIEW = true;
  const storageKey = k => PREVIEW ? 'chatgpt.preview.' + k : k;
  const S = {
    data: null, tab: null, choice: {}, ext: { id: null, ext: 0, leaveNow: false },
    prep: null, prepCtl: null, stations: null, stCtl: null, sim: null, pos: null, watch: null, expanded: {}, rt: {}, wx: null, flip: {}, justFlip: null, lang: (load('hk.lang') || 'jp'), last: null, timer: null, bound: false,
    ux: null, userScrollAt: 0, autoScrolling: false, justOpened: null, slide: '', scrollNow: true, alerted: {}, lastCount: null
  };

  const APP_VER = 'v33-chatgpt-nav-preview';
  function load(k, d) { try { const v = root.localStorage.getItem(storageKey(k)); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function save(k, v) { try { root.localStorage.setItem(storageKey(k), JSON.stringify(v)); } catch (e) { /* 無痕模式等情況略過 */ } }
  function drop(k) { try { root.localStorage.removeItem(storageKey(k)); } catch (e) { /* ignore */ } }

  function getNow() { return S.sim ? new Date(S.sim.base + (Date.now() - S.sim.real)) : new Date(); }
  function planFor(day) { return S.choice[day.date] || day.defaultPlan || day.plans[0].id; }
  function mapsUrl(it) {
    return 'https://www.google.com/maps/dir/?api=1&destination=' + encodeURIComponent(it.q) + '&travelmode=' + (it.mode || 'transit');
  }
  function toast(msg) {
    const t = $('toast'); if (!t) return;
    t.textContent = msg; t.className = 'show';
    root.clearTimeout(toast.t); toast.t = root.setTimeout(() => { t.className = ''; }, 2600);
  }

  /* ---------- 自訂異動：換景點、改時間、加刪一站 ---------- */
  function edits() { return S.prepCtl ? S.prepCtl.getEdits() : {}; }
  function eff(day) { return E.applyEdits(day, planFor(day), edits()); }
  const ekey = (kind, date, plan, id) => kind + '|' + date + '|' + plan + '|' + id;

  // 時間軸用：把「＋15／＋30／現在出發」暫時套進去，後面的行程即時重排（不存成自訂）
  function liveEff(day, a, now) {
    const plan = planFor(day);
    if (!a || !S.ext.id || !a.cur || a.cur.virtual || a.cur.id !== S.ext.id || E.jstDate(now) !== day.date) return eff(day);
    const k = ekey('m', day.date, plan, a.cur.id), base = edits()[k];
    const keep = base && !base.reset ? base : {};
    const d = S.ext.leaveNow ? Math.max(5, Math.round((now - a.cur.start) / 60000)) : a.cur.dur + S.ext.ext;
    const extra = {}; extra[k] = Object.assign({}, keep, { ts: Date.now(), d: d, tmp: true });
    return E.applyEdits(day, plan, Object.assign({}, edits(), extra));
  }
  function takeAlt(fixedId, alt, day) {
    day = day || curDay(); const plan = planFor(day);
    if (!S.prepCtl) { toast('需要先打開行程資料'); return; }
    S.prepCtl.edit(ekey('r', day.date, plan, fixedId), { s: alt.s, e: alt.e, label: alt.label || '' });
    if (S.ux) S.ux.play('done');
    toast('已改搭 ' + (alt.label || alt.s) + '，後面的行程已重排');
  }

  // 這班誤點：出發與抵達都往後推 N 分（若已改搭，就在改搭的班次上再推），後面的行程跟著重排
  const isTransit = it => it.kind === 'fixed' && /號|号|JX\d|巴士|バス|地鐵|地下鉄|線|Airport|Lilac|班機|航班/.test(it.orig || it.t);
  function addMin(hhmm, n) { const m = (parseInt(hhmm.slice(0, 2), 10) * 60 + parseInt(hhmm.slice(3), 10) + n + 1440) % 1440; return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); }
  function setDelay(it, n, day) {
    day = day || curDay(); const plan = planFor(day);
    if (!S.prepCtl) { toast('需要先打開行程資料'); return; }
    const key = ekey('r', day.date, plan, it.id), cur = (S.prepCtl.getEdits() || {})[key];
    const base = cur && !cur.reset ? { s: cur.delay ? addMin(cur.s, -cur.delay) : cur.s, e: cur.delay ? addMin(cur.e, -cur.delay) : cur.e, label: cur.label || '' } : { s: it.origS || it.s, e: it.origE || it.e, label: '' };
    S.prepCtl.edit(key, { s: addMin(base.s, n), e: addMin(base.e, n), label: base.label, delay: n });
    if (S.ux) S.ux.play('alert');
    toast('已記錄誤點 ' + n + ' 分，後面的行程已重排');
  }

  /* ---------- 分析 ---------- */
  // Device-only preview state; never part of shared trip edits.
  const routeKey = (day, it) => JSON.stringify([S.data.trip.version || '', day.date, planFor(day), it.id, it.q || '', it.mode || '', it.t]);
  const progressKey = day => JSON.stringify([S.data.trip.version || '', day.date, planFor(day)]);
  function routeRecord(day, it) {
    const r = load('hk.navBudget.preview', {})[routeKey(day, it)];
    return r || null;
  }
  function getProgress(day) { return load('hk.navProgress.preview', {})[progressKey(day)] || null; }
  function setProgress(day, p) {
    const all = load('hk.navProgress.preview', {}), key = progressKey(day);
    if (p) all[key] = p; else delete all[key];
    save('hk.navProgress.preview', all);
    S.ext = { id: null, ext: 0, leaveNow: false }; save('hk.ext', S.ext); render();
  }
  function editRoute(day, it) {
    const all = load('hk.navBudget.preview', {}), key = routeKey(day, it), old = all[key];
    const example = it.id === 'C01A' && /Vessel/.test(it.t) && it.mode === 'walking';
    const ask = (label, value) => {
      const raw = root.prompt(label, value == null ? '' : String(value));
      if (raw === null) return null;
      if (!raw.trim() || !Number.isFinite(Number(raw)) || Number(raw) < 0 || Number(raw) > 720) { toast('請輸入 0～720 分鐘'); return null; }
      return Math.ceil(Number(raw));
    };
    const nav = ask('導航時間（分鐘）：請先查 Google Maps，輸入從實際出發點到本項目的路線時間。不是直線距離。', old ? old.nav : example ? 9 : null);
    if (nav === null) return;
    const service = ask('必要作業（分鐘）：櫃檯、叫車等待、換尿布、報到等尚未包含的時間。', old ? old.service : example ? 8 : 0);
    if (service === null) return;
    const buffer = ask('額外安全緩衝（分鐘）：雪地、推車、延誤等；已計入的時間不要重複加。', old ? old.buffer : example ? 7 : 5);
    if (buffer === null) return;
    all[key] = { nav, service, buffer, at: Date.now(), source: '手動導航估算' };
    save('hk.navBudget.preview', all); render(); toast('導航估算已更新（僅此裝置）');
  }
  function clearRoute(day, it) {
    const all = load('hk.navBudget.preview', {}); delete all[routeKey(day, it)];
    save('hk.navBudget.preview', all); render();
  }

  function compute(now, today) {
    if (!today) return null;
    const items = E.materialize(eff(today).day, planFor(today));
    const routes = {};
    items.forEach(it => { const r = routeRecord(today, it); if (r) routes[it.id] = r; });
    const progress = getProgress(today);
    const opts = { routes, progress };
    let a = E.analyze(items, today, now, opts);
    a.progress = progress;
    if (S.ext.id) {
      const trial = E.analyze(items, today, now, Object.assign({}, opts, { ext: S.ext.ext, leaveNow: S.ext.leaveNow, holdId: S.ext.id, until: S.ext.until }));
      trial.progress = progress;
      if (trial.cur && trial.cur.id === S.ext.id && (trial.mode === 'adjust' || trial.mode === 'free')) a = trial;
      else { S.ext = { id: null, ext: 0, leaveNow: false }; save('hk.ext', S.ext); }
    }
    return { items, a, day: today };
  }

  /* ---------- 畫面片段 ---------- */
  function li(s) { return '<li>' + s + '</li>'; }

  function heroModel(ctx) {
    const { a, now, phase } = ctx;
    if (phase === 'pre') {
      const n = E.daysUntil(S.data, now);
      return { cls: 'h-gray', html:
        '<div class="hero-top">旅程倒數</div><div class="count">' + n + ' 天</div>' +
        '<div class="count-sub">' + esc(S.data.trip.name) + ' · ' + md(S.data.trip.start) + ' 出發</div>' +
        '<ul class="hero-lines">' + li('還沒出發。想預覽旅途中的樣子，點右上角 ⚙ 用「模擬時間」。') + '</ul>' };
    }
    if (phase === 'post' || !a) {
      return { cls: 'h-gray', html: '<div class="hero-top">旅程資料</div><div class="count">已結束</div><div class="count-sub">這份行程只涵蓋 ' + md(S.data.trip.start) + '–' + md(S.data.trip.end) + '</div>' };
    }
    const L = [];
    if (a.mode === 'empty' || a.mode === 'done') {
      return { cls: 'h-gray', html: '<div class="hero-top">今天</div><div class="count">行程已結束</div><div class="count-sub">好好休息</div>' + (a.progress ? '<button class="hero-btn" data-act="nav-progress-reset">恢復依時鐘判斷</button>' : '') };
    }
    if (a.mode === 'before') {
      L.push(li('今天第一件事：<b>' + E.fmtTime(a.next.start) + '</b> ' + esc(a.next.t)));
      return { cls: 'h-gray', html: '<div class="hero-top">今天還沒開始</div><div class="count">' + E.fmtDur(a.toNext) + '</div><div class="count-sub">後開始「' + esc(a.next.t) + '」</div><ul class="hero-lines">' + L.join('') + '</ul>' };
    }
    if (a.mode === 'onboard') {
      if (a.after) L.push(li('接著：<b>' + E.fmtTime(a.after.start) + '</b> ' + esc(a.after.t)));
      if (a.F) L.push(li('下一個固定行程：<b>' + E.fmtTime(a.F.start) + '</b> ' + esc(a.F.t)));
      return { cls: 'h-gray', html: '<div class="hero-top">進行中 · ' + esc(a.cur.t) + '</div><div class="count">' + E.fmtDur(a.remaining) + '</div><div class="count-sub">後結束（' + E.fmtTime(a.cur.end) + '）</div><ul class="hero-lines">' + L.join('') + '</ul>' };
    }
    const cur = a.cur;
    const top = '現在 · ' + esc(cur.t) + (a.manual ? '（手動進度）' : '');
    if (a.progress) L.push(li('手動進度優先於時鐘；完成下一站時請再次標記。') + '<button class="hero-btn" data-act="nav-progress-reset">恢復依時鐘判斷</button>');
    else L.push(li('目前依時鐘推定位置；提早完成時請在時間軸標記。'));
    if (a.mode === 'free') {
      L.push(li('今天沒有更多固定班次，不用趕時間。'));
      if (a.next) L.push(li('接著：<b>' + E.fmtTime(a.next.start) + '</b> ' + esc(a.next.t)));
      sun(a, L);
      return { cls: 'h-green', html: '<div class="hero-top">' + top + '</div><div class="count">' + '自由安排' + '</div><div class="count-sub">今日沒有後續固定行程；仍須留意營業／日落與退房限制</div><ul class="hero-lines">' + L.join('') + '</ul>' };
    }
    const F = a.F;
    const walking = cur.kind === 'move' || cur.kind === 'wait';
    const budgets = a.budgets || [];
    const routeDetails = budgets.filter(b => b.route).map(b =>
      '<div>' + esc(b.item.t) + '：導航 ' + b.route.nav + '＋作業 ' + b.route.service + '＋緩衝 ' + b.route.buffer + ' 分（手動；' + E.fmtTime(new Date(b.route.at)) + ' JST）</div>').join('');
    if (a.next) L.push(li('下一步：<b>' + esc(a.next.t) + '</b>'));
    if (a.next && a.next.kind === 'move') L.push('<button class="hero-btn" data-act="nav-budget-today" data-v="' + esc(a.next.id) + '">設定下一段導航時間</button>');
    L.push(li('必要鏈：' + E.fmtDur(a.needed) + '；額外緩衝 ' + E.fmtDur(a.planned - a.needed) + '。' +
      (a.unknownMoves ? '尚有 ' + a.unknownMoves + ' 段移動沿用原排程。' : '') +
      (a.routeCount ? '已輸入 ' + a.routeCount + ' 段導航估算。' : '尚無導航估算，依原排程推算。')));
    if (routeDetails) L.push('<li>' + routeDetails + '</li>');
    if (a.stayComfort >= 0) L.push(li('建議 <b>' + E.fmtTime(a.comfortLeave) + '</b> 前離開（還有 ' + E.fmtDur(a.stayComfort) + '）'));
    else L.push(li('已超過建議離開時間 ' + E.fmtDur(-a.stayComfort)));
    if (a.stayLatest >= 0) L.push(li('最晚 <b>' + E.fmtTime(a.latestLeave) + '</b> 離開（候車緩衝全用掉）'));
    else L.push(li('已超過最晚離開時間'));
    if (S.ext.leaveNow) {
      L.push(li('<b>現在出發</b>：' + (a.slackComfort >= 0 ? '比原計畫多出 ' + E.fmtDur(a.slackComfort) + ' 餘裕' : '仍比建議晚 ' + E.fmtDur(-a.slackComfort))));
    } else if (S.ext.ext > 0) {
      const res = a.status === 'green' ? '不影響後面行程' :
        a.status === 'yellow' ? '趕得上，但緩衝只剩 ' + E.fmtDur(a.slackLatest) : '會錯過「' + esc(F.t) + '」';
      L.push(li('多待 <b>' + S.ext.ext + ' 分</b> → ' + E.fmtTime(a.newEnd) + ' 離開：' + res));
    }
    if (a.status === 'red') {
      if (a.alt) L.push(li('<span class="warn">下一個選擇：' + esc(a.alt.alt.label) + ' ' + a.alt.alt.s + ' → ' + a.alt.alt.e + '（後面整體晚 ' + a.alt.delayArrive + ' 分）</span>') +
        '<button class="hero-btn" data-act="take-alt" data-v="' + esc(F.id) + '|' + esc(a.alt.alt.s) + '">改搭 ' + esc(a.alt.alt.label) + '，重排後面行程</button>');
      else {
        const later = (F.alts || []).filter(x => !x.earlier);
        L.push(li('<span class="warn">' + (later.length ? '列出的備用班次（最晚 ' + later[later.length - 1].s + '）也趕不上，請用 Google 地圖查下一班。' : '這一項沒有列較晚的備用班次，請用 Google 地圖查下一班。') + '</span>'));
      }
    }
    sun(a, L);
    return { cls: 'h-' + a.status, html:
      '<div class="hero-top">' + top + ' <span class="pill">' + STATE_LABEL[a.status] + '</span></div>' +
      '<div class="count">' + (walking ? '移動中' : a.stayComfort >= 0 ? E.fmtDur(a.stayComfort) : '建議出發') + '</div>' +
      '<div class="count-sub">' + (walking ? '完成本段後標記進度，再計算停留餘裕' : a.stayComfort >= 0 ? '還可停留（估算）' : a.stayLatest >= 0 ? '正在消耗安全緩衝' : '可能錯過原定行程') + ' · 「' + esc(F.t) + '」' + E.fmtTime(F.start) + '</div>' +
      '<ul class="hero-lines">' + L.join('') + '</ul>' +
      ((S.ext.ext > 0 || S.ext.leaveNow) ? '<button class="link" data-act="reset">重設調整</button>' : '') };
  }
  function sun(a, L) {
    if (a.sunsetIn == null) return;
    const near = a.sunsetIn <= 180 || (a.cur && a.cur.out);
    if (!near || a.sunsetIn < -60) return;
    L.push(li(a.sunsetIn > 0 ? '日落 ' + (a.sunsetApprox ? '約 ' : '') + E.fmtTime(a.sunset) + '（還有 ' + E.fmtDur(a.sunsetIn) + '）' : '已日落'));
    if (a.sunsetWarn) L.push(li('<span class="warn">⚠ 待到 ' + E.fmtTime(a.newEnd) + ' 已過日落，戶外又冷又暗</span>'));
  }

  function navItem(a) {
    if (!a) return null;
    if (a.cur && a.cur.kind === 'move' && a.cur.q) return a.cur;
    return [a.next || a.after || a.F].find(x => x && x.q) || null;
  }

  function barHTML(a) {
    const can = a && (a.mode === 'adjust' || a.mode === 'free') && a.cur && a.cur.kind === 'flex';
    const dis = can ? '' : ' disabled';
    const nav = navItem(a);
    return '<button data-act="ext" data-v="15"' + dis + '>' + (a && a.manual ? '再待15分' : '原定＋15分') + '</button>' +
      '<button data-act="ext" data-v="30"' + dis + '>' + (a && a.manual ? '再待30分' : '原定＋30分') + '</button>' +
      '<button data-act="leave"' + dis + (S.ext.leaveNow ? ' class="on"' : '') + '>現在出發</button>' +
      (nav ? '<a class="btn" href="' + mapsUrl(nav) + '" target="_blank" rel="noopener">導航</a>' : '<button disabled>導航</button>');
  }

  function detailHTML(it, day) {
    const p = [];
    if (it.w) p.push('<div class="d-line">📍 ' + esc(it.w) + '</div>');
    if (it.note) p.push('<div class="d-note">' + esc(it.note) + '</div>');
    if (it.alts && it.alts.length) {
      p.push('<div class="d-alts"><b>備用班次</b>' + it.alts.map(a =>
        '<div>' + (a.earlier ? '⏪ 較早' : '⏩ 較晚') + ' ' + esc(a.label) + '　' + a.s + ' → ' + a.e + '</div>').join('') + '</div>');
    }
    if (S.pos && it.lat != null) p.push('<div class="d-line">距你約 ' + E.distanceKm(S.pos, it).toFixed(1) + ' km（直線，座標為概略值）</div>');
    const jp = S.stCtl && S.stCtl.jpFor ? S.stCtl.jpFor(it.id) : null;
    if (jp && jp.rt) {
      p.push('<div class="d-acts"><button class="chip" data-act="rt" data-v="' + esc(it.id + '|' + jp.rt + '|' + (day ? day.date : '')) + '">📡 查即時運行</button>' +
        '<a class="chip" href="' + RT_PAGES[jp.rt] + '" target="_blank" rel="noopener">官方運行資訊 ↗</a></div>' + (S.rt[it.id] ? S.rt[it.id].html : ''));
    }
    if (jp && jp.name) p.push('<div class="d-sign"><div class="d-sign-h">🇯🇵 現場看板找這些字</div><div><small>車名</small><b>' + esc(jp.name) + '</b></div><div><small>上車</small><b>' + esc(jp.from) + '</b></div><div><small>下車</small><b>' + esc(jp.to) + '</b></div><div><small>方向</small><b>' + esc(jp.dir) + '</b></div>' + (jp.kind === 'jr' ? '<div class="d-sign-n">月台看板的「行先」可能寫更遠的終點站，認車名和號數最準。</div>' : '') + '</div>');
    const jpText = jp && jp.copy ? jp.copy : (it.q || '');
    if (jpText || it.q) {
      if (jpText) p.push('<div class="d-jp">🇯🇵 ' + esc(jpText) + '</div>');
      p.push('<div class="d-acts">' + (it.q ? '<a class="chip" href="' + mapsUrl(it) + '" target="_blank" rel="noopener">開 Google 地圖</a>' : '') +
        (jpText ? '<button class="chip" data-act="copy" data-v="' + esc('🇯🇵 ' + jpText) + '">複製地名（給司機看）</button>' : '') + '</div>');
    }
    if (day && it.kind === 'move') {
      const r = routeRecord(day, it);
      p.push('<div class="d-note">' + (r ? '手動導航估算：' + r.nav + '＋必要作業 ' + r.service + '＋安全緩衝 ' + r.buffer + ' 分' : '尚未設定導航估算；目前沿用原排程。') + '</div>' +
        '<div class="d-acts"><button class="chip" data-act="nav-budget" data-v="' + esc(it.id) + '">設定導航時間</button>' +
        (r ? '<button class="chip" data-act="nav-budget-clear" data-v="' + esc(it.id) + '">清除估算</button>' : '') + '</div>');
    }
    if (day && E.jstDate(getNow()) === day.date) {
      p.push('<div class="d-acts">' + (it.kind === 'flex' ? '<button class="chip" data-act="nav-here" data-v="' + esc(it.id) + '">我在這一站</button>' : '') +
        '<button class="chip" data-act="nav-done" data-v="' + esc(it.id) + '">已完成這一段</button></div>');
    }
    if (S.prepCtl && it.kind !== 'fixed' && day) {
      p.push('<div class="d-acts edit-acts">' +
        '<button class="chip" data-act="edit-item" data-v="' + esc(it.id) + '">✎ 改這一站</button>' +
        '<button class="chip" data-act="add-after" data-v="' + esc(it.id) + '">＋ 後面加一站</button>' +
        '<button class="chip" data-act="del-item" data-v="' + esc(it.id) + '">🗑 刪除</button>' +
        (it.ed ? '<button class="chip" data-act="reset-item" data-v="' + esc(it.id) + '">↩ 還原這一站</button>' : '') + '</div>');
    }
    if (S.stCtl && S.stCtl.hasGuide(it.id)) p.push('<div class="d-acts"><button class="chip" data-act="guide" data-v="' + esc(it.id) + '">🚉 站內怎麼走</button><button class="chip" data-act="board" data-v="">班次看板</button></div>');
    if (it.kind === 'fixed' && S.prepCtl && ((it.alts && it.alts.length) || it.alted)) {
      p.push('<div class="d-acts">' + (it.alts || []).map(x => '<button class="chip" data-act="pick-alt" data-v="' + esc(it.id) + '|' + esc(x.s) + '">改搭 ' + esc(x.label) + ' ' + x.s + '</button>').join('') +
        (it.alted ? '<button class="chip" data-act="reset-alt" data-v="' + esc(it.id) + '">↩ 改回原班次 ' + esc(it.origS || '') + '</button>' : '') + '</div>');
    }
    if (S.prepCtl && isTransit(it)) {
      p.push('<div class="delay"><div class="delay-h">⏱ 這班誤點了？<small>出發、抵達都往後推，後面行程自動重排</small></div><div class="d-acts">' +
        [5, 10, 15, 20, 30, 45].map(n => '<button class="chip' + (it.delay === n ? ' on' : '') + '" data-act="delay" data-v="' + esc(it.id) + '|' + n + '">+' + n + ' 分</button>').join('') +
        (it.delay ? '<button class="chip" data-act="delay-clear" data-v="' + esc(it.id) + '">↩ 沒誤點了</button>' : '') + '</div></div>');
    }
    if (it.kind === 'fixed' && S.prepCtl && !(it.alts && it.alts.length) && !isTransit(it)) p.push('<div class="d-note">🔒 固定班次／預約不能在 App 裡改（避免誤動）。</div>');
    return p.join('') || '<div class="d-note">沒有更多資訊</div>';
  }

  function editBannerHTML(day) {
    const info = S.dayInfo; if (!S.prepCtl || !info) return '';
    let h = '';
    if (info.edited) h += '<div class="notice sim">✎ 這天有 ' + info.edited + ' 處自訂　<button class="link" data-act="reset-day">還原本日</button></div>';
    (info.conflicts || []).forEach(c => {
      h += '<div class="notice warn">⚠ 「' + esc(c.anchorT) + '」' + c.anchorS + ' 會來不及：前面的行程超出 ' + c.over + ' 分。請縮短停留或刪掉一站。</div>';
    });
    return h;
  }

  /* 搭車項目（JR／地鐵／公車）：點列車名稱在中文和日文看板寫法之間翻面 */
  function jpOf(it) { const j = S.stCtl && S.stCtl.jpFor ? S.stCtl.jpFor(it.id) : null; return j && j.name ? j : null; }
  function jpTitle(it) {
    const j = jpOf(it); if (!j) return null;
    return (j.kind === 'bus' ? '🚌 ' : j.kind === 'subway' ? 'Ⓜ️ ' : '🚆 ') + j.name + '：' + j.from + ' → ' + j.to + '（' + j.dir + '）';
  }
  function showJp(it, key) { return !!jpOf(it) && ((S.lang !== 'zh') !== !!S.flip[key]); }
  function ttlFor(it, key) { return showJp(it, key) ? jpTitle(it) : it.t; }
  function timelineHTML(ctx) {
    const { items, day, now, a } = ctx;
    const isToday = E.jstDate(now) === day.date;
    const curId = isToday && a && a.cur && !a.cur.virtual ? a.cur.id : null;
    const nowIdx = isToday ? (() => { const i = items.findIndex(x => x.start.getTime() > now.getTime()); return i < 0 ? items.length : i; })() : -1;
    const nowLine = '<li class="nowline" id="nowline" aria-hidden="true"><span>現在 ' + E.fmtTime(now) + '</span></li>';
    return items.map((it, i) => {
      const past = isToday && now.getTime() >= it.end.getTime() && it.id !== curId;
      const st = STATUS[it.st] || STATUS.tentative;
      const open = S.expanded[day.date + '/' + it.id];
      const rk = day.date + '/' + it.id, isNow = it.id === curId;
      let just = false;
      if (past) { S.doneSeen = S.doneSeen || {}; if (S.doneReady && !S.doneSeen[rk]) just = true; S.doneSeen[rk] = 1; }
      let pct = null, veh = '';
      if (isNow) {
        pct = Math.max(0, Math.min(100, Math.round((now - it.start) / Math.max(1, it.end - it.start) * 100)));
        const jp = jpOf(it);
        const ic = jp ? (jp.kind === 'bus' ? '🚌' : jp.kind === 'subway' ? '🚇' : '🚆') : /巴士|バス/.test(it.t) ? '🚌' : /JX|航班|班機/.test(it.t) ? '✈️' : isTransit(it) ? '🚆' : it.kind === 'move' ? '🚶' : '';
        if (ic) veh = '<span class="veh" style="top:' + (8 + pct * 0.84) + '%">' + ic + '</span>';
      }
      const html = '<li class="row k-' + it.kind + (past ? ' past' : '') + (just ? ' justdone' : '') + (isNow ? ' now' : '') + '" data-row="' + esc(rk) + '">' +
        '<div class="tm"><b>' + it.s + '</b><span>' + it.e + '</span></div><div class="dot">' + veh + '</div>' +
        '<div class="body"><div class="ttl' + (jpTitle(it) ? ' flippable' : '') + (S.justFlip === day.date + '/' + it.id ? ' flipin' : '') + '" data-flip="' + (jpTitle(it) ? '1' : '') + '">' + esc(ttlFor(it, day.date + '/' + it.id)) + '</div>' +
        '<div class="meta"><span class="badge ' + st[1] + '">' + st[0] + '</span><span>' + it.dur + ' 分</span><span>' + KIND[it.kind] + '</span>' +
          (it.delay ? '<span class="badge st-late">⏱ 誤點 ' + it.delay + ' 分</span>' : it.alted ? '<span class="badge st-cand">🔁 已改班次</span>' : it.ed ? '<span class="badge st-cand">✎ 自訂</span>' : '') + (it.live ? '<span class="badge st-back">依你的調整</span>' : '') + (it.shifted ? '<span class="badge st-tent">時間已重排</span>' : '') + '</div>' +
        (pct != null ? '<div class="prog" aria-label="進度 ' + pct + '%"><i style="width:' + pct + '%"></i></div>' : '') +
        (S.prepCtl && it.kind !== 'fixed' ? '<div class="rowacts"><button class="rowbtn" data-act="edit-item" data-v="' + esc(it.id) + '">↔ 換地點</button><button class="rowbtn" data-act="add-after" data-v="' + esc(it.id) + '">＋ 後面加</button></div>' : '') +
        (open ? '<div class="detail' + (S.justOpened === day.date + '/' + it.id ? ' opening' : '') + '">' + detailHTML(it, day) + '</div>' : '') + '</div></li>';
      return (i === nowIdx ? nowLine : '') + html;
    }).join('') + (nowIdx === items.length && items.length ? nowLine : '') +
      (S.prepCtl && items.length ? '<li class="addrow"><button class="addstop" data-act="add-after" data-v="' + esc(items[items.length - 1].id) + '">＋ 在這天最後新增一個地點</button></li>' : '');
  }

  function plansHTML(day) {
    if (day.plans.length < 2) return '';
    const sel = planFor(day), decided = !!S.choice[day.date];
    return '<div class="plan-title">這天有 ' + day.plans.length + ' 套方案' + (decided ? '' : '（尚未決定，先顯示「' + esc(E.getPlan(day, sel).label) + '」）') + '</div>' +
      '<div class="plan-row">' + day.plans.map(p => {
        const st = STATUS[p.st] || STATUS.tentative;
        return '<button class="plan ' + (p.id === sel ? 'on' : 'off') + '" data-plan="' + esc(p.id) + '" data-date="' + day.date + '">' +
          esc(p.label) + '<small>' + st[0] + '</small></button>';
      }).join('') + '</div>';
  }

  function bannerHTML(now) {
    const out = [];
    if (S.simPos) out.push('<div class="notice sim">📍 模擬位置：' + esc(S.simPos.label || (S.simPos.lat.toFixed(4) + ', ' + S.simPos.lng.toFixed(4))) + '　<button class="link" data-act="simpos-stop">回到真實定位</button></div>');
    if (S.sim) out.push('<div class="notice sim">🕒 模擬時間（日本時間）' + md(E.jstDate(getNow())) + ' ' + E.fmtTime(getNow()) + '　<button class="link" data-act="sim-stop">回到現實</button></div>');
    const v = E.verifyInfo(S.data, now);
    if (v && v.state === 'due') out.push('<div class="notice warn">⚠ 已進入出發前一週：請重新核對 JR／巴士時刻與各項預約。<button class="link" data-act="open-settings">核對清單</button></div>');
    else if (v && v.state === 'soon') out.push('<div class="notice">📋 ' + md(v.verifyBy) + ' 前請重新核對班次（還有 ' + v.daysToVerify + ' 天）。<button class="link" data-act="open-settings">核對清單</button></div>');
    return out.join('');
  }



  /* ---------- 日文求助卡 ---------- */
  // 日文求助卡：{漢字|よみ} 會變成漢字上方的假名。days 是會用到的日期，當天自動展開。
  const HELP = [
    { t: '👶 帶孩子', p: [
      ['{子|こ}ども{用|よう}の{椅子|いす}はありますか？', '有兒童椅嗎？'],
      ['ミルク{用|よう}のお{湯|ゆ}をいただけますか？', '可以給我泡奶用的熱水嗎？'],
      ['おむつ{交換台|こうかんだい}はどこですか？', '尿布台在哪裡？'],
      ['{授乳室|じゅにゅうしつ}はありますか？', '有哺乳室嗎？'],
      ['ベビーカーのまま{入|はい}れますか？', '推車可以直接進去嗎？'],
      ['エレベーターはどこですか？', '電梯在哪裡？'],
      ['ベビーカーを{預|あず}けられますか？', '推車可以寄放嗎？'],
      ['{子|こ}ども{用|よう}のトイレはありますか？', '有兒童用的廁所嗎？'],
      ['{多目的|たもくてき}トイレはどこですか？', '多功能廁所在哪裡？'],
      ['{電子|でんし}レンジで{温|あたた}めていただけますか？', '可以用微波爐幫我加熱嗎？'],
      ['この{子|こ}は２{歳|さい}です。', '這孩子兩歲。'],
      ['{子|こ}どもは{何歳|なんさい}から{料金|りょうきん}がかかりますか？', '小孩幾歲開始要收費？'],
      ['{子|こ}どもが{寝|ね}ているので、{少|すこ}し{待|ま}ってもいいですか？', '孩子在睡覺，可以稍等一下嗎？'],
      ['おむつはどこで{買|か}えますか？', '哪裡買得到尿布？'],
      ['{子|こ}ども{用|よう}の{防寒具|ぼうかんぐ}はどこで{売|う}っていますか？', '兒童保暖衣物哪裡有賣？'],
      ['{子|こ}どもと{一緒|いっしょ}に{座|すわ}れる{席|せき}はありますか？', '有可以跟孩子坐在一起的位子嗎？']] },
    { t: '🍜 用餐', p: [
      ['{大人|おとな}２{人|ふたり}と{子|こ}ども１{人|ひとり}です。', '兩個大人、一個小孩。'],
      ['{子|こ}ども{用|よう}の{取|と}り{皿|ざら}とスプーンをください。', '請給我兒童用的小盤子和湯匙。'],
      ['{辛|から}くない{料理|りょうり}はありますか？', '有不辣的菜嗎？'],
      ['お{会計|かいけい}をお{願|ねが}いします。', '麻煩結帳。'],
      ['{予約|よやく}していません。{何分|なんぷん}くらい{待|ま}ちますか？', '沒有預約，大概要等幾分鐘？'],
      ['ベビーカーを{横|よこ}に{置|お}ける{席|せき}はありますか？', '有可以把推車放旁邊的位子嗎？'],
      ['おすすめは{何|なん}ですか？', '推薦什麼？'],
      ['これと{同|おな}じものをください。', '請給我跟這個一樣的。（指照片或別桌）'],
      ['{子|こ}どもと{分|わ}けて{食|た}べてもいいですか？', '可以跟孩子分著吃嗎？'],
      ['{小|ちい}さいお{椀|わん}をもう{一|ひと}つください。', '請再給我一個小碗。'],
      ['お{水|みず}をください。', '請給我水。'],
      ['{持|も}ち{帰|かえ}りできますか？', '可以外帶嗎？'],
      ['カードは{使|つか}えますか？', '可以刷卡嗎？'],
      ['{中国語|ちゅうごくご}か{英語|えいご}のメニューはありますか？', '有中文或英文菜單嗎？']] },
    { t: '🚕 交通・住宿', p: [
      ['タクシーを{呼|よ}んでいただけますか？', '可以幫我叫計程車嗎？'],
      ['この{住所|じゅうしょ}までお{願|ねが}いします。', '請載我到這個地址。（再出示地址）'],
      ['チャイルドシートはありますか？', '有兒童安全座椅嗎？'],
      ['{荷物|にもつ}を{預|あず}かっていただけますか？', '可以幫我寄放行李嗎？'],
      ['この{電車|でんしゃ}はこの{駅|えき}に{止|と}まりますか？', '這班車會停這一站嗎？（再指站名）'],
      ['トランクに{荷物|にもつ}とベビーカーを{入|い}れてもいいですか？', '行李和推車可以放後車廂嗎？'],
      ['ここで{止|と}めてください。', '請在這裡停車。'],
      ['{領収書|りょうしゅうしょ}をください。', '請給我收據。'],
      ['{何番線|なんばんせん}ですか？', '在第幾號月台？'],
      ['{北広島|きたひろしま}に{止|と}まりますか？', '會停北廣島嗎？'],
      ['この{切符|きっぷ}で{乗|の}れますか？', '這張票能搭嗎？'],
      ['{指定席|していせき}を{変更|へんこう}したいです。', '我想改指定席。'],
      ['{乗|の}り{遅|おく}れました。{次|つぎ}の{電車|でんしゃ}に{乗|の}れますか？', '我沒趕上車，可以搭下一班嗎？'],
      ['チェックアウトは{何時|なんじ}ですか？', '幾點退房？'],
      ['{暖房|だんぼう}の{使|つか}い{方|かた}を{教|おし}えてください。', '請教我暖氣怎麼用。']] },
    { t: '🆘 緊急', p: [
      ['{子|こ}どもが{熱|ねつ}を{出|だ}しました。{近|ちか}くの{病院|びょういん}を{教|おし}えてください。', '孩子發燒了，請告訴我附近的醫院。'],
      ['{救急車|きゅうきゅうしゃ}を{呼|よ}んでください。', '請幫我叫救護車。'],
      ['{子|こ}どもが{迷子|まいご}になりました。{助|たす}けてください。', '孩子走失了，請幫幫我。'],
      ['{日本語|にほんご}が{話|はな}せません。{台湾|たいわん}から{来|き}ました。', '我不會說日文，我從台灣來。'],
      ['{子|こ}どもが{吐|は}きました。', '孩子吐了。'],
      ['{子|こ}どもが{転|ころ}んで{頭|あたま}を{打|う}ちました。', '孩子跌倒撞到頭。'],
      ['{小児科|しょうにか}はありますか？', '有小兒科嗎？'],
      ['{子|こ}ども{用|よう}の{解熱剤|げねつざい}はありますか？', '有兒童退燒藥嗎？'],
      ['{薬|くすり}のアレルギーはありません。', '沒有藥物過敏。'],
      ['{中国語|ちゅうごくご}を{話|はな}せる{人|ひと}はいますか？', '有會說中文的人嗎？'],
      ['{財布|さいふ}をなくしました。', '我的錢包不見了。'],
      ['パスポートをなくしました。', '我的護照不見了。'],
      ['{交番|こうばん}はどこですか？', '派出所在哪裡？'],
      ['{旅行保険|りょこうほけん}に{入|はい}っています。', '我有保旅遊險。']] },
    { t: '✈️ 新千歲機場', days: ['2027-01-16', '2027-01-22'], p: [
      ['JR{新千歳空港駅|しんちとせくうこうえき}はどこですか？', 'JR 新千歲機場站在哪裡？'],
      ['{札幌|さっぽろ}までの{切符|きっぷ}を{大人|おとな}２{枚|まい}ください。', '請給我兩張到札幌的成人票。'],
      ['{荷物|にもつ}が{出|で}てきません。', '我的行李沒出來。'],
      ['コインロッカーはどこですか？', '寄物櫃在哪裡？'],
      ['{国際線|こくさいせん}ターミナルへはどう{行|い}けばいいですか？', '國際線航廈怎麼走？'],
      ['スターラックスのカウンターはどこですか？', '星宇航空的櫃檯在哪裡？'],
      ['{免税|めんぜい}の{手続|てつづ}きはどこでできますか？', '免稅手續在哪裡辦？'],
      ['{税関|ぜいかん}で{免税品|めんぜいひん}を{見|み}せる{必要|ひつよう}がありますか？', '需要在海關出示免稅品嗎？'],
      ['{子|こ}ども{連|づ}れの{優先|ゆうせん}レーンはありますか？', '有帶小孩的優先通道嗎？'],
      ['ベビーカーは{搭乗口|とうじょうぐち}まで{使|つか}えますか？', '推車可以推到登機門嗎？']] },
    { t: '🛷 開拓之村（馬橇）', days: ['2027-01-17'], p: [
      ['{馬|ば}そりに{乗|の}りたいです。', '我想搭馬橇。'],
      ['{整理券|せいりけん}はどこでもらえますか？', '號碼牌在哪裡領？'],
      ['{次|つぎ}の{馬|ば}そりは{何時|なんじ}ですか？', '下一班馬橇幾點？'],
      ['２{歳|さい}の{子|こ}どもも{乗|の}れますか？', '兩歲小孩也能搭嗎？'],
      ['ベビーカーで{回|まわ}れますか？', '推著推車逛得了嗎？'],
      ['{写真|しゃしん}を{撮|と}ってもいいですか？', '可以拍照嗎？'],
      ['{暖|あたた}かい{休憩所|きゅうけいじょ}はありますか？', '有溫暖的休息處嗎？'],
      ['{食堂|しょくどう}は{何時|なんじ}までですか？', '食堂開到幾點？'],
      ['{新札幌駅|しんさっぽろえき}{行|ゆ}きのバス{停|てい}はどこですか？', '往新札幌站的公車站牌在哪裡？'],
      ['タクシーを{呼|よ}んでいただけますか？{新札幌駅|しんさっぽろえき}まで{行|い}きたいです。', '可以幫我叫計程車嗎？我想到新札幌站。']] },
    { t: '👘 美月櫻（和服租借）', days: ['2027-01-17', '2027-01-18'], p: [
      ['{予約|よやく}しています。{名前|なまえ}はこちらです。', '我有預約，名字在這裡。（出示訂單）'],
      ['２{歳|さい}の{男|おとこ}の{子|こ}のサイズはありますか？', '有兩歲男童的尺寸嗎？'],
      ['{着付|きつ}けは{何分|なんぷん}くらいかかりますか？', '換裝大概要多久？'],
      ['ヘアセットもお{願|ねが}いします。', '也麻煩幫忙做頭髮。'],
      ['{寒|さむ}いので、{中|なか}に{暖|あたた}かいものを{着|き}てもいいですか？', '很冷，裡面可以穿保暖衣物嗎？'],
      ['{雪|ゆき}の{日|ひ}でも{歩|ある}きやすい{履物|はきもの}はありますか？', '有下雪天也好走的鞋子嗎？'],
      ['{荷物|にもつ}をここに{置|お}いていってもいいですか？', '行李可以先放在這裡嗎？'],
      ['{返却|へんきゃく}は{何時|なんじ}までですか？', '幾點前要歸還？'],
      ['{帯|おび}が{苦|くる}しいので、{少|すこ}し{緩|ゆる}めてください。', '腰帶太緊，請鬆一點。'],
      ['{汚|よご}してしまいました。すみません。', '不小心弄髒了，對不起。']] },
    { t: '⛩ 北海道神宮・北大', days: ['2027-01-17', '2027-01-18'], p: [
      ['{写真|しゃしん}を{撮|と}っていただけますか？', '可以幫我們拍照嗎？'],
      ['ここを{押|お}すだけです。', '按這裡就好。'],
      ['{縦|たて}と{横|よこ}、{両方|りょうほう}お{願|ねが}いします。', '直的、橫的都麻煩拍一張。'],
      ['ここで{写真|しゃしん}を{撮|と}ってもいいですか？', '這裡可以拍照嗎？'],
      ['お{守|まも}りはどこで{買|か}えますか？', '哪裡可以買御守？'],
      ['{子|こ}どもの{健康|けんこう}のお{守|まも}りはありますか？', '有保佑小孩健康的御守嗎？'],
      ['{御朱印|ごしゅいん}をいただけますか？', '可以給我御朱印嗎？'],
      ['{門|もん}は{何時|なんじ}に{閉|し}まりますか？', '幾點關門？'],
      ['クラーク{像|ぞう}はどこですか？', '克拉克像在哪裡？'],
      ['{正門|せいもん}はどちらですか？', '正門在哪一邊？']] },
    { t: '🏡 VILLA BRAMARE（北廣島）', days: ['2027-01-18', '2027-01-19', '2027-01-20'], p: [
      ['チェックインをお{願|ねが}いします。{予約|よやく}しています。', '麻煩辦入住，我有預約。'],
      ['{明日|あした}の{朝|あさ}９{時|じ}にタクシーを{予約|よやく}していただけますか？', '可以幫我預約明天早上 9 點的計程車嗎？'],
      ['{北広島駅|きたひろしまえき}までお{願|ねが}いします。', '麻煩到北廣島站。'],
      ['{近|ちか}くにスーパーかコンビニはありますか？', '附近有超市或便利商店嗎？'],
      ['キッチンの{使|つか}い{方|かた}を{教|おし}えてください。', '請教我廚房怎麼用。'],
      ['お{風呂|ふろ}のお{湯|ゆ}の{入|い}れ{方|かた}を{教|おし}えてください。', '請教我浴缸怎麼放熱水。'],
      ['Wi-Fiのパスワードを{教|おし}えてください。', '請告訴我 Wi-Fi 密碼。'],
      ['ゴミはどこに{捨|す}てればいいですか？', '垃圾要丟在哪裡？'],
      ['{暖房|だんぼう}がつきません。', '暖氣打不開。'],
      ['チェックアウトは１１{時|じ}ですよね？', '退房是 11 點，對吧？']] },
    { t: '🦑 小樽（運河・購物）', days: ['2027-01-19'], p: [
      ['{運河|うんが}へはどう{行|い}けばいいですか？', '運河怎麼走？'],
      ['いか{太郎|たろう}はどこですか？', 'いか太郎在哪裡？'],
      ['オルゴール{堂|どう}はどこですか？', '音樂盒堂在哪裡？'],
      ['{試食|ししょく}してもいいですか？', '可以試吃嗎？'],
      ['これを{二|ふた}つください。', '這個給我兩個。'],
      ['お{土産|みやげ}{用|よう}に{袋|ふくろ}を{分|わ}けてください。', '送人的請幫我分開裝袋。'],
      ['{賞味期限|しょうみきげん}はいつまでですか？', '保存期限到什麼時候？'],
      ['{台湾|たいわん}に{持|も}って{帰|かえ}れますか？', '可以帶回台灣嗎？'],
      ['{免税|めんぜい}になりますか？', '可以免稅嗎？'],
      ['{小樽駅|おたるえき}まで{歩|ある}いて{何分|なんぷん}ですか？', '走到小樽站要幾分鐘？']] },
    { t: '🐧 旭山動物園・旭川', days: ['2027-01-21'], p: [
      ['{今日|きょう}はペンギンの{散歩|さんぽ}がありますか？', '今天有企鵝散步嗎？'],
      ['ペンギンの{散歩|さんぽ}はどこで{見|み}られますか？', '企鵝散步在哪裡看？'],
      ['{何時|なんじ}から{並|なら}べばいいですか？', '幾點開始等比較好？'],
      ['ベビーカーを{借|か}りられますか？', '可以借推車嗎？'],
      ['{暖|あたた}かく{休|やす}める{場所|ばしょ}はありますか？', '有可以取暖休息的地方嗎？'],
      ['ホッキョクグマはどこですか？', '北極熊在哪裡？'],
      ['アザラシ{館|かん}はどこですか？', '海豹館在哪裡？'],
      ['３{時|じ}に{正門|せいもん}で{待|ま}っていてください。', '請 3 點在正門等我們。'],
      ['{予約|よやく}した{者|もの}です。{旭川駅|あさひかわえき}までお{願|ねが}いします。', '我是預約的乘客，麻煩到旭川站。'],
      ['{特急|とっきゅう}に{間|ま}に{合|あ}いますか？', '趕得上特急嗎？']] }
  ];
  const RUBY_RE = /\{([^|{}]+)\|([^{}]+)\}/g;
  // 漢字加上假名（ruby）；其餘文字照常跳脫
  function rb(s) {
    let out = '', last = 0, m;
    RUBY_RE.lastIndex = 0;
    while ((m = RUBY_RE.exec(s))) { out += esc(s.slice(last, m.index)) + '<ruby>' + esc(m[1]) + '<rt>' + esc(m[2]) + '</rt></ruby>'; last = RUBY_RE.lastIndex; }
    return out + esc(s.slice(last));
  }
  const plainJp = s => String(s).replace(RUBY_RE, '$1');
  // 發音用「讀音」而不是漢字：{北海道|ほっかいどう} → ほっかいどう，避免語音引擎把漢字讀錯
  const jpReading = s => String(s).replace(RUBY_RE, '$2').replace(/[「」『』（）()～〜…]/g, ' ');
  function stopSpeak() { try { if (root.speechSynthesis) root.speechSynthesis.cancel(); } catch (e) { /* ignore */ } }
  function speakJp(text, rate) {
    const ss = root.speechSynthesis;
    if (!ss || typeof root.SpeechSynthesisUtterance === 'undefined') { toast('這個瀏覽器不支援語音朗讀'); return; }
    try {
      ss.cancel();
      const u = new root.SpeechSynthesisUtterance(text);
      u.lang = 'ja-JP'; u.rate = rate || 1;
      const all = ss.getVoices() || [], ja = all.filter(x => /^ja/i.test(x.lang));
      if (ja.length) u.voice = ja.find(x => /kyoko|o-ren|enhanced|premium/i.test(x.name)) || ja[0];
      else if (all.length) toast('手機還沒有日文語音：設定 → 輔助使用 → 朗讀內容 → 聲音 → 日文，下載一個');
      ss.speak(u);
    } catch (e) { toast('語音朗讀失敗'); }
  }
  function sayPhrase(si, i, rate) {
    const x = HELP[si] && HELP[si].p[i]; if (!x) return;
    speakJp(jpReading(x[0]), rate);
  }
  function helpToday() { try { return E.jstDate(getNow()); } catch (e) { return ''; } }
  function openHelp() {
    const today = helpToday();
    let h = '';
    HELP.forEach((sec, si) => {
      const isToday = (sec.days || []).indexOf(today) >= 0;
      h += '<div class="hp-scroll' + (isToday ? ' open' : '') + '"><button class="hp-head" data-act="help-sec" data-v="' + si + '" aria-expanded="' + isToday + '">' +
        '<span class="hp-t"><span class="hp-label">' + esc(sec.t) + '</span></span>' + (isToday ? '<span class="hp-today">今天</span>' : '') +
        '<span class="hp-cord"></span><span class="hp-n">' + sec.p.length + ' 句</span><span class="hp-arrow">▾</span></button><div class="hp-body"><div class="hp-paper">';
      sec.p.forEach((x, i) => { h += '<div class="hp-row"><button class="hp" data-act="phrase" data-v="' + si + '|' + i + '"><b>' + rb(x[0]) + '</b><small>' + esc(x[1]) + '</small></button><button class="hp-say" data-act="say" data-v="' + si + '|' + i + '|1" aria-label="聽日文發音">🔊</button></div>'; });
      h += '</div></div><div class="hp-roll"></div></div>';
    });
    h += '<div class="hp-sec">📞 電話（點了直接撥）</div><div class="hp-tel"><a href="tel:119">🚑 119 救護車・火災</a><a href="tel:110">👮 110 警察</a><a href="tel:05038162787">☎ 訪日旅客熱線 050-3816-2787（中文・24 小時）</a></div>';
    $('help-list').innerHTML = h;
    $('help').className = 'sheet open';
    try { if (root.speechSynthesis) root.speechSynthesis.getVoices(); } catch (e) { /* 先喚醒語音清單 */ }
  }
  // 捲軸展開／收起：量出內容高度，讓紙由上往下攤開（下方捲棒跟著往下走），收起時反向捲回
  function toggleHelpSec(si) {
    const box = document.querySelectorAll('#help-list .hp-scroll')[si]; if (!box) return;
    const body = box.querySelector('.hp-body'), head = box.querySelector('.hp-head');
    const open = !box.classList.contains('open');
    head.setAttribute('aria-expanded', String(open));
    const still = root.matchMedia && root.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (box._t) { root.clearTimeout(box._t); box._t = null; }
    const done = () => { box.classList.remove('anim'); body.style.height = ''; body.style.transitionDuration = ''; box._t = null; };
    if (still) { box.classList.toggle('open', open); done(); return; }
    const full = body.scrollHeight;
    const ms = Math.round(Math.max(500, Math.min(1400, full * 1.1)));
    box.classList.add('anim');
    body.style.transitionDuration = ms + 'ms';
    if (open) {
      body.style.height = '0px'; box.classList.add('open'); void body.offsetHeight;
      body.style.height = body.scrollHeight + 'px';
      if (S.ux) S.ux.play('tick');
      const sh = $('help'), top = head.getBoundingClientRect().top;
      if (sh && (top < 0 || top > 140)) sh.scrollTo({ top: sh.scrollTop + top - 70, behavior: 'smooth' });
    } else {
      body.style.height = full + 'px'; void body.offsetHeight;
      body.style.height = '0px';
      box._t = root.setTimeout(() => { box.classList.remove('open'); done(); }, ms);
      return;
    }
    box._t = root.setTimeout(done, ms);
  }
  function showPhrase(si, i) {
    const x = HELP[si] && HELP[si].p[i]; if (!x) return;
    $('phrase').innerHTML = '<div class="pj">' + rb(x[0]) + '</div><div class="pz">' + esc(x[1]) + '</div><div class="pbtns"><button class="pbtn" data-act="say" data-v="' + si + '|' + i + '|1">🔊 聽發音</button><button class="pbtn" data-act="say" data-v="' + si + '|' + i + '|0.6">🐢 慢速</button></div><div class="px">點空白處關閉</div>';
    $('phrase').className = 'phrase open';
  }

  /* ---------- 天氣與日落（Open-Meteo，免金鑰；只在出發前 16 天內有預報） ---------- */
  const WX_CITY = {
    sapporo: { name: '札幌', lat: 43.0618, lon: 141.3545 },
    otaru: { name: '小樽', lat: 43.1907, lon: 140.9947 },
    asahikawa: { name: '旭川', lat: 43.7706, lon: 142.3650 }
  };
  function wxCity(day) {
    const s = (day.title || '') + ' ' + (day.lodging || '');
    if (/小樽/.test(day.title || '')) return 'otaru';
    if (/^旭川/.test(day.lodging || '') || /旭川|鷹栖/.test(day.title || '')) return 'asahikawa';
    return /旭川/.test(s) && !/札幌/.test(day.lodging || '') ? 'asahikawa' : 'sapporo';
  }
  function wxIcon(c) {
    if (c == null) return ['', ''];
    if (c === 0) return ['☀️', '晴'];
    if (c <= 2) return ['🌤', '晴時多雲'];
    if (c === 3) return ['☁️', '陰'];
    if (c === 45 || c === 48) return ['🌫', '霧'];
    if (c >= 51 && c <= 57) return ['🌦', '毛毛雨'];
    if ((c >= 61 && c <= 67) || (c >= 80 && c <= 82)) return ['🌧', '雨'];
    if (c >= 71 && c <= 77) return ['🌨', c >= 75 ? '大雪' : '下雪'];
    if (c === 85 || c === 86) return ['🌨', '陣雪'];
    if (c >= 95) return ['⛈', '雷雨'];
    return ['🌥', ''];
  }
  const isSnow = c => c != null && ((c >= 71 && c <= 77) || c === 85 || c === 86);
  function wxFor(date, city) { const w = S.wx && S.wx[city]; return w && w.days && w.days[date] || null; }
  async function wxLoad(force) {
    if (!S.data) return;
    S.wx = S.wx || load('hk.wx', {}) || {};
    const today = E.jstDate(getNow());
    const last = new Date(Date.parse(today + 'T00:00:00+09:00') + 15 * 864e5).toISOString().slice(0, 10);
    const days = S.data.days.filter(d => d.date >= today && d.date <= last);
    if (!days.length) return;
    const cities = Array.from(new Set(days.map(wxCity)));
    let changed = false;
    for (const c of cities) {
      const w = S.wx[c];
      if (!force && w && Date.now() - (w.at || 0) < 3 * 3600e3) continue;
      const C = WX_CITY[c];
      const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + C.lat + '&longitude=' + C.lon +
        '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,snowfall_sum,sunset&timezone=Asia%2FTokyo&forecast_days=16';
      try {
        const r = await root.fetch(url, { cache: 'no-store' }); if (!r.ok) continue;
        const j = await r.json(), d = j.daily || {}, out = {};
        (d.time || []).forEach((dt, i) => {
          out[dt] = { c: d.weather_code[i], hi: d.temperature_2m_max[i], lo: d.temperature_2m_min[i],
            pp: d.precipitation_probability_max ? d.precipitation_probability_max[i] : null,
            sn: d.snowfall_sum ? d.snowfall_sum[i] : null, ss: d.sunset ? String(d.sunset[i]).slice(11, 16) : null };
        });
        S.wx[c] = { at: Date.now(), days: out }; changed = true;
      } catch (e) { /* 沒網路時沿用舊資料 */ }
    }
    if (changed) { save('hk.wx', S.wx); render(); }
  }
  function wxLine(day) {
    const city = wxCity(day), C = WX_CITY[city], w = wxFor(day.date, city);
    const ss = (w && w.ss) || day.sunset;
    const sun = ss ? '🌇 日落 ' + ss + (w && w.ss ? '' : (day.sunsetApprox ? '（約）' : '')) : '';
    if (!w) {
      const daysTo = Math.round((Date.parse(day.date + 'T00:00:00+09:00') - Date.parse(E.jstDate(getNow()) + 'T00:00:00+09:00')) / 864e5);
      return '<div class="wx"><span class="wx-c">' + esc(C.name) + '</span>' + (daysTo > 15 ? '<span class="wx-dim">天氣預報約出發前 2 週才有</span>' : '<span class="wx-dim">天氣讀取中或離線</span>') + (sun ? '<span>' + sun + '</span>' : '') + '</div>';
    }
    const ic = wxIcon(w.c);
    return '<div class="wx' + (isSnow(w.c) ? ' wx-snow' : '') + '"><span class="wx-ic">' + ic[0] + '</span><span class="wx-c">' + esc(C.name) + ' ' + esc(ic[1]) + '</span>' +
      '<span class="wx-t">' + Math.round(w.hi) + '° / ' + Math.round(w.lo) + '°</span>' +
      (w.pp != null ? '<span>☂ ' + w.pp + '%</span>' : '') + (w.sn ? '<span>❄ ' + w.sn + ' cm</span>' : '') +
      (sun ? '<span>' + sun + '</span>' : '') + '</div>' +
      (w.lo <= -10 ? '<div class="wx-tip">很冷：孩子手套、帽子、暖暖包都帶上</div>' : '');
  }

  /* ---------- 主繪製 ---------- */
  function render() {
    if (!S.data) return;
    const now = getNow();
    const phase = E.phase(S.data, now);
    const today = E.dayFor(S.data, now);
    const ctx = compute(now, today) || {};
    const a = ctx.a || null;
    S.last = { a, today, now };

    const hasPrep = !!(S.prep && S.prepCtl);
    if (!S.tab || (!(S.tab === 'prep' && hasPrep) && !S.data.days.some(d => d.date === S.tab))) S.tab = today ? today.date : (phase === 'pre' && hasPrep ? 'prep' : S.data.days[0].date);
    const onPrep = S.tab === 'prep' && hasPrep;
    const day = S.data.days.find(d => d.date === S.tab) || S.data.days[0];
    const todayDate = E.jstDate(now);

    $('tabs').innerHTML = (hasPrep ? '<button class="tab' + (onPrep ? ' on' : '') + '" data-tab="prep">行前<small>準備</small></button>' : '') + S.data.days.map(d =>
      '<button class="tab' + (d.date === S.tab ? ' on' : '') + (d.date === todayDate ? ' today' : '') + '" data-tab="' + d.date + '">' + md(d.date) + '<small>' + esc(d.dow || '') + (wxFor(d.date, wxCity(d)) ? ' ' + wxIcon(wxFor(d.date, wxCity(d)).c)[0] : '') + '</small></button>').join('');
    $('banner').innerHTML = bannerHTML(now);

    ['hero', 'plans', 'daybar', 'timeline'].forEach(id => { $(id).style.display = onPrep ? 'none' : ''; });
    $('bar').style.display = onPrep ? 'none' : '';
    $('prepview').style.display = onPrep ? 'block' : 'none';
    if (onPrep) {
      S.prepCtl.render(true);
      $('foot').innerHTML = esc(S.data.trip.disclaimer || '') + '<br>資料查核日 ' + esc(S.data.trip.checked || '');
      return;
    }

    const h = heroModel({ a, now, phase });
    { const sd = S.data.days.find(d => d.date === S.tab) || today; const w = sd && wxFor(sd.date, wxCity(sd)); doc.body.classList.toggle('snowing', !!(w && isSnow(w.c))); }
    $('hero').className = 'hero ' + h.cls;
    $('hero').innerHTML = h.html;

    const dayEff = a && a.manual ? eff(day) : liveEff(day, a, now);
    S.dayInfo = dayEff.info;
    $('plans').innerHTML = plansHTML(day);
    $('daybar').innerHTML = '<div class="daytitle">' + md(day.date) + '（' + esc(day.dow || '') + '）' + esc(day.title) + '</div>' +
      wxLine(day) + '<div class="lodging">🛏 ' + esc(day.lodging || '') + '</div>' + (day.note ? '<div class="daynote">' + esc(day.note) + '</div>' : '') + editBannerHTML(day);

    const dayItems = E.materialize(dayEff.day, planFor(day));
    const dayCtx = (S.last.today && S.last.today.date === day.date) ? { a } : { a: null };
    $('timeline').innerHTML = timelineHTML({ items: dayItems, day, now, a: dayCtx.a });
    $('bar').innerHTML = barHTML(a);
    $('foot').innerHTML = esc(S.data.trip.disclaimer || '') + '<br>資料查核日 ' + esc(S.data.trip.checked || '');
    const loc = $('btn-loc'); if (loc) loc.className = (S.watch != null || S.simPos) ? 'on' : '';
    afterRender(a, day, now);
    if (S.map && S.map.isOpen()) S.map.refresh();
  }


  /* ---------- 道央地圖側欄：把某一天的地點、我的位置、下一站交給 map.js ---------- */
  function mapModel() {
    if (!S.data) return null;
    const now = getNow(), today = E.dayFor(S.data, now);
    const tabDay = S.data.days.find(d => d.date === S.tab);
    const date = S.mapDay || (today ? today.date : (tabDay ? tabDay.date : S.data.days[0].date));
    const day = S.data.days.find(d => d.date === date) || S.data.days[0];
    const items = E.materialize(eff(day).day, planFor(day));
    const isToday = !!today && today.date === day.date;
    const km = (a, b) => root.HKMap.distKm(a, b);
    const pts = []; let skipped = 0;
    items.forEach(it => {
      if (it.lat == null || it.lng == null) { if (it.q) skipped++; return; }
      const t = String(it.t || ''), head = t.split('：')[0];
      pts.push({
        id: it.id, t: t, q: it.q || '', mode: it.mode, lat: it.lat, lng: it.lng, time: E.fmtTime(it.start),
        short: head.length > 14 ? head.slice(0, 13) + '…' : head,
        icon: /駅/.test(it.q || '') ? '🚉' : /東急|VILLA|ベッセル/.test(it.q || '') ? '🛏' : null,
        done: isToday && it.end <= now, cur: isToday && it.start <= now && now < it.end
      });
    });
    const cur = pts.find(p => p.cur) || null;
    const nextP = isToday ? pts.find(p => !p.done && !p.cur && (!cur || km(cur, p) > 0.15)) : null;
    const note = skipped ? '另有 ' + skipped + ' 個項目還沒有座標（例如你自己新增或改過地點的），不會標在地圖上。' : '';
    return {
      date: day.date, isToday: isToday, pts: pts, nextId: nextP ? nextP.id : null, curId: cur ? cur.id : null,
      pos: S.pos || null, note: note,
      days: S.data.days.map(d => ({ date: d.date, md: md(d.date), on: d.date === day.date, today: !!today && today.date === d.date }))
    };
  }
  /* 住宿：從當天（或前一天）的 lodging 名稱，找出資料裡同名項目的座標 */
  function hotelName(s) { return String(s || '').replace(/（.*$/, '').replace(/\(.*$/, '').trim(); }
  function hotelCoord(name) {
    const key = name.replace(/\s/g, '').toLowerCase(); let hit = null;
    if (!key) return null;
    S.data.days.forEach(d => d.plans.forEach(p => p.items.forEach(it => {
      if (hit || it.lat == null || !it.q) return;
      if (String(it.w || '').replace(/\s/g, '').toLowerCase().indexOf(key) >= 0) hit = it;
    })));
    return hit;
  }
  function mapLodging(date) {
    if (!S.data) return null;
    const day = S.data.days.find(d => d.date === date) || S.data.days[0], name = hotelName(day.lodging);
    const it = name && hotelCoord(name); if (!it) return null;
    return { name: name, q: it.q, lat: it.lat, lng: it.lng };
  }
  function mapAnchors() {
    const seen = {}, out = [];
    S.data.days.forEach(d => { const h = mapLodging(d.date); if (h) { const k = h.lat.toFixed(3) + ',' + h.lng.toFixed(3); if (!seen[k]) { seen[k] = 1; out.push({ lat: h.lat, lng: h.lng }); } } });
    return out;
  }
  function showBig(jp, zh) {
    S.bigJp = jp;
    $('phrase').innerHTML = '<div class="pj">' + esc(jp) + '</div><div class="pz">' + esc(zh) + '</div><div class="pbtns"><button class="pbtn" data-act="say-big">🔊 聽發音</button></div><div class="px">點空白處關閉</div>';
    $('phrase').className = 'phrase open';
  }

  function mapAllPoints() {
    const seen = {}, out = [];
    S.data.days.forEach(d => d.plans.forEach(p => p.items.forEach(it => {
      if (it.lat == null || it.lng == null) return; const k = it.lat.toFixed(4) + ',' + it.lng.toFixed(4);
      if (!seen[k]) { seen[k] = 1; out.push({ lat: it.lat, lng: it.lng }); }
    })));
    return out;
  }

  /* ---------- 繪製後的動態效果 ---------- */
  function afterRender(a, day, now) {
    const UX = S.ux, main = doc.querySelector('main');
    if (main && S.slide) { main.classList.remove('enter-l', 'enter-r'); void main.offsetWidth; main.classList.add(S.slide); }
    S.slide = ''; S.justOpened = null;
    const hero = $('hero');
    // 倒數最後 10 分鐘：整張卡脈動，並提醒一次
    if (a && a.F && a.mode === 'adjust' && a.toFixed != null && a.toFixed <= 10 && a.toFixed > 0) {
      hero.classList.add('urgent');
      const key = E.jstDate(now) + '/' + a.F.id;
      if (!S.alerted[key]) { S.alerted[key] = true; if (UX) UX.play('alert'); toast('距「' + a.F.t + '」還有 ' + a.toFixed + ' 分鐘'); }
    }
    if (root.Pixel) hero.insertAdjacentHTML('beforeend', root.Pixel.mascot(hero.className));
    const c = hero.querySelector('.count');
    if (c) {
      const txt = c.textContent, prev = S.lastCount;
      c.innerHTML = Array.from(txt).map((ch, i) => /\d/.test(ch) ? '<span class="dg' + (prev != null && prev.length === txt.length && prev[i] !== ch ? ' flip' : '') + '">' + ch + '</span>' : esc(ch)).join('');
      if (prev != null && prev.length !== txt.length) c.classList.add('tick');
      S.lastCount = txt;
    }
    // 時間軸對齊「現在」：切到當天時對齊；使用者 60 秒沒滑動時也會自動對回去
    if (S.scrollNow || Date.now() - S.userScrollAt > 60000) { const f = S.scrollNow; S.scrollNow = false; alignNow(f); }
    updateGoNow();
    if (UX) {
      const p = UX.prefs();
      doc.querySelectorAll('[data-ux]').forEach(b => b.classList.toggle('on', !!p[b.getAttribute('data-ux')]));
      const lb = $('btn-lang'); if (lb) lb.textContent = S.lang === 'zh' ? '中' : '日';
      const g = $('btn-glove'); if (g) g.className = p.glove ? 'on' : '';
    }
  }
  function alignNow(smooth) {
    const target = doc.querySelector('.row.now') || $('nowline');
    if (!target) return;
    const hb = doc.querySelector('header').getBoundingClientRect().bottom;
    const y = root.scrollY + target.getBoundingClientRect().top - hb - 56;
    S.autoScrolling = true;
    root.scrollTo({ top: Math.max(0, y), behavior: smooth && S.ux && !S.ux.reduce() ? 'smooth' : 'auto' });
    root.setTimeout(() => { S.autoScrolling = false; updateGoNow(); }, 600);
  }
  function updateGoNow() {
    const nl = $('nowline'), b = $('gonow'); if (!b) return;
    if (!nl) { b.className = ''; return; }
    const r = nl.getBoundingClientRect(), hb = doc.querySelector('header').getBoundingClientRect().bottom;
    const vis = r.top > hb && r.bottom < root.innerHeight - 90;
    b.className = vis ? '' : 'show ' + (r.top <= hb ? 'up' : 'down');
  }
  function onScroll() {
    const h = doc.querySelector('header'), y = root.scrollY;
    if (y > 90) h.classList.add('compact'); else if (y < 16) h.classList.remove('compact', 'peek');
    if (!S.autoScrolling) h.classList.remove('peek');
    updateGoNow();
  }
  function tabList() { return (S.prep && S.prepCtl ? ['prep'] : []).concat(S.data.days.map(d => d.date)); }
  function setTab(t) {
    const L = tabList(), from = L.indexOf(S.tab), to = L.indexOf(t);
    if (to < 0 || t === S.tab) return;
    S.slide = to > from ? 'enter-l' : 'enter-r';
    S.tab = t; S.scrollNow = true; render();
    const tb = doc.querySelector('[data-tab="' + t + '"]'); if (tb && tb.scrollIntoView) tb.scrollIntoView({ inline: 'center', block: 'nearest' });
  }


  /* ---------- 編輯視窗 ---------- */
  const EDIT = { ctx: null };
  function curDay() { return S.data.days.find(d => d.date === S.tab) || S.data.days[0]; }
  function baseItem(day, id) { return E.getPlan(day, planFor(day)).items.find(x => x.id === id) || null; }
  function dur(it) { const f = h => Number(h.slice(0, 2)) * 60 + Number(h.slice(3)); return f(it.e) - f(it.s); }
  function openEditor(mode, id) {
    const day = curDay(), plan = planFor(day), ed = edits();
    const eitems = E.materialize(eff(day).day, plan);
    const it = eitems.find(x => x.id === id);
    if (!it) return;
    let f;
    if (mode === 'edit') {
      const base = baseItem(day, id), m = ed[ekey('m', day.date, plan, id)], ad = ed[ekey('a', day.date, plan, id)];
      const src = ad && !ad.del ? ad : (m && !m.reset ? m : {});
      f = {
        t: src.t || it.t, q: src.q || (it.q || ''), n: src.n != null ? src.n : (it.note || ''),
        d: src.d || (base ? dur(base) : it.dur)
      };
      EDIT.ctx = { mode: 'edit', day: day.date, plan: plan, id: id, added: !base };
    } else {
      f = { t: '', q: '', n: '', d: 30 };
      EDIT.ctx = { mode: 'add', day: day.date, plan: plan, after: id, id: 'u' + Date.now().toString(36) };
    }
    $('ed-title').textContent = mode === 'edit' ? '換成別的地方' : '在「' + it.t + '」後面加一站';
    $('ed-t').value = f.t; $('ed-q').value = f.q; $('ed-n').value = f.n; $('ed-d').value = f.d;
    $('editor').className = 'sheet open';
    editPreview();
  }
  function closeEditor() { $('editor').className = 'sheet'; EDIT.ctx = null; }
  function readFields() {
    const d = Math.round(Number($('ed-d').value));
    return { t: $('ed-t').value.trim(), q: $('ed-q').value.trim(), n: $('ed-n').value.trim(), d: d };
  }
  function candidate(fields) {
    const c = EDIT.ctx, day = S.data.days.find(x => x.date === c.day), e2 = Object.assign({}, edits());
    const ts = Date.now();
    if (c.mode === 'add') e2[ekey('a', c.day, c.plan, c.id)] = Object.assign({ ts: ts, after: c.after }, fields);
    else if (c.added) e2[ekey('a', c.day, c.plan, c.id)] = Object.assign({ ts: ts, after: (edits()[ekey('a', c.day, c.plan, c.id)] || {}).after }, fields);
    else {
      const base = baseItem(day, c.id), m = { ts: ts };
      if (fields.t && fields.t !== base.t) m.t = fields.t;
      if (fields.q && fields.q !== (base.q || '')) m.q = fields.q;
      if (fields.n !== (base.note || '')) m.n = fields.n === '' ? ' ' : fields.n;
      if (fields.d && fields.d !== dur(base)) m.d = fields.d;
      e2[ekey('m', c.day, c.plan, c.id)] = Object.keys(m).length > 1 ? m : { ts: ts, reset: true };
    }
    return { day: day, edits: e2 };
  }
  function editPreview() {
    const c = EDIT.ctx; if (!c) return;
    const f = readFields(), box = $('ed-prev');
    if (!f.t) { box.innerHTML = '<div class="d-note">請先輸入名稱。</div>'; return; }
    if (!(f.d >= 5 && f.d <= 600)) { box.innerHTML = '<div class="d-note">停留時間請填 5～600 分鐘。</div>'; return; }
    const cand = candidate(f), r = E.applyEdits(cand.day, c.plan, cand.edits);
    const before = E.materialize(eff(cand.day).day, c.plan), after = E.materialize(r.day, c.plan);
    const bmap = {}; before.forEach(x => { bmap[x.id] = x; });
    const moved = after.filter(x => x.id === c.id || (bmap[x.id] && (bmap[x.id].s !== x.s || bmap[x.id].e !== x.e)));
    let h = '';
    (r.info.conflicts || []).forEach(x => { h += '<div class="notice warn">⚠ 「' + esc(x.anchorT) + '」' + x.anchorS + ' 會來不及，超出 ' + x.over + ' 分。請縮短停留，或刪掉這段之後的一站。</div>'; });
    const anchors = Object.keys(r.info.slacks || {}).filter(id => after.some(x => x.id === id && x.start >= after.find(y => y.id === c.id).start));
    if (!(r.info.conflicts || []).length && anchors.length) {
      const id0 = anchors[0], an = after.find(x => x.id === id0);
      const sl = Math.max(0, r.info.slacks[id0]);
      h += sl < 10 ? '<div class="notice warn">⚠ 勉強排得下：離「' + esc(an.t) + '」' + an.s + ' 只剩 ' + sl + ' 分緩衝（後面的空檔與緩衝已被用掉），很容易來不及。</div>'
        : '<div class="notice">✔ 排得下：離「' + esc(an.t) + '」' + an.s + ' 還剩 ' + sl + ' 分緩衝。</div>';
    } else if (!anchors.length && !(r.info.conflicts || []).length) h += '<div class="notice">這之後沒有固定班次，時間比較自由。</div>';
    h += '<div class="d-note"><b>時間變化</b></div><ul style="margin:4px 0 0;padding-left:18px">' + moved.slice(0, 8).map(x => '<li>' + x.s + '–' + x.e + '　' + esc(x.t) + '</li>').join('') + '</ul>';
    box.innerHTML = h;
  }
  function saveEditor() {
    const c = EDIT.ctx; if (!c) return;
    const f = readFields();
    if (!f.t) { toast('請先輸入名稱'); return; }
    if (!(f.d >= 5 && f.d <= 600)) { toast('停留時間請填 5～600 分鐘'); return; }
    const cand = candidate(f), key = c.mode === 'add' || c.added ? ekey('a', c.day, c.plan, c.id) : ekey('m', c.day, c.plan, c.id);
    const v = cand.edits[key];
    const fields = Object.assign({}, v); delete fields.ts;
    S.prepCtl.edit(key, fields);
    closeEditor(); toast(c.mode === 'add' ? '已新增，後面的時間已重算' : '已更新，後面的時間已重算');
  }
  function delItem(id) {
    const day = curDay(), plan = planFor(day), base = baseItem(day, id);
    if (base) S.prepCtl.edit(ekey('x', day.date, plan, id), { v: true });
    else S.prepCtl.edit(ekey('a', day.date, plan, id), { del: true, t: '已刪除' });
    toast('已刪除（留下空檔）。可在「還原本日」找回');
  }
  function resetItem(id) {
    const day = curDay(), plan = planFor(day);
    if (!baseItem(day, id)) { delItem(id); return; }
    S.prepCtl.editMany(['m', 'x', 'r'].map(k => ({ key: ekey(k, day.date, plan, id), fields: { reset: true } })));
    toast('已還原這一站');
  }
  function resetDay() {
    const day = curDay(), plan = planFor(day), pre = day.date + '|' + plan + '|';
    const list = Object.keys(edits()).filter(k => k.slice(2, 2 + pre.length) === pre).map(k => ({ key: k, fields: { reset: true } }));
    if (list.length) S.prepCtl.editMany(list);
    toast('已還原本日');
  }


  /* ---------- 即時運行資料（經 Cloudflare Worker 轉送 JR 北海道官網 JSON） ---------- */
  const RT_PROXY = 'https://jr-proxy.sonicalexsonic.workers.dev'; // worker/jr-proxy.js
  const RT_PATH = '/webunkou/json/senku/senku_03.json';
  const RT_PAGES = { airport: 'https://www3.jrhokkaido.co.jp/webunkou/area_spo.html', express: 'https://www3.jrhokkaido.co.jp/webunkou/area_doo.html' };
  const RT_NAME = { airport: '快速 Airport', express: '特急' };
  async function rtLoad() {
    if (!RT_PROXY) throw new Error('轉送伺服器還沒設定');
    const ctl = root.AbortController ? new root.AbortController() : null;
    const timer = ctl ? root.setTimeout(() => ctl.abort(), 10000) : null;
    try {
      const r = await root.fetch(RT_PROXY + RT_PATH + '?t=' + Math.floor(Date.now() / 60000), { cache: 'no-store', signal: ctl ? ctl.signal : undefined });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return JSON.parse((await r.text()).replace(/^﻿/, ''));
    } catch (e) { throw new Error(e && e.name === 'AbortError' ? '逾時' : (e && e.message) || '未知錯誤'); }
    finally { if (timer) root.clearTimeout(timer); }
  }
  function rtStrip(s) { return String(s).replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim(); }
  function rtText(x) { // 官方列表格式未公開：把每筆裡的文字欄位串起來顯示
    if (x == null) return '';
    if (typeof x !== 'object') return rtStrip(x);
    return Object.keys(x).map(k => rtText(x[k])).filter(Boolean).join(' ');
  }
  function rtHTML(j, key, travelDate) {
    const td = j.today || {}, ss = td.senkuStatus || {}, bad = !!ss[key];
    const isToday = travelDate === E.jstDate(getNow());
    const lines = [];
    (td.gaikyo || []).forEach(g => { const s = rtStrip([g.time, g.title, g.honbun].filter(Boolean).join(' ')); if (s) lines.push(s); });
    (td.senkuComments || []).concat(td.areaComments || []).forEach(c => { const s = rtText(c); if (s) lines.push(s); });
    const uk = (td.unkyuTrains || []).map(rtText).filter(Boolean), ck = (td.chienTrains || []).map(rtText).filter(Boolean);
    return '<div class="rt-box ' + (bad ? 'rt-bad' : 'rt-ok') + '">' +
      '<div class="rt-head">' + (bad ? '⚠ ' + RT_NAME[key] + '：有停駛或延誤' : '✔ ' + RT_NAME[key] + '：目前沒有停駛、延誤資訊') + '</div>' +
      '<div class="rt-time">官方資料時間：' + esc(j.time || '') + (isToday ? '' : '（這是今天的狀況，不是搭車當天）') + '</div>' +
      (lines.length ? '<ul>' + lines.map(s => '<li>' + esc(s) + '</li>').join('') + '</ul>' : '') +
      (uk.length ? '<div class="rt-sub">停駛列車</div><ul>' + uk.map(s => '<li>' + esc(s) + '</li>').join('') + '</ul>' : '') +
      (ck.length ? '<div class="rt-sub">延誤列車</div><ul>' + ck.map(s => '<li>' + esc(s) + '</li>').join('') + '</ul>' : '') +
      '<div class="rt-note">官方只報停駛和較大的延誤，沒有月台資訊；換月台請看現場發車標。</div></div>';
  }
  async function rtCheck(id, key, date) {
    S.rt[id] = { html: '<div class="rt-box">📡 查詢中…</div>' }; render();
    try { const j = await rtLoad(); S.rt[id] = { html: rtHTML(j, key, date) }; }
    catch (e) { S.rt[id] = { html: '<div class="rt-box rt-bad"><div class="rt-head">✖ 讀不到即時資料（' + esc(e.message) + '）</div><div class="rt-note">請直接看官方運行資訊。</div></div>' }; }
    render();
  }
  function rtDemo() {
    const out = $('rt-out'); if (!out) return;
    const sample = { time: '2027年1月16日 16時20分現在', today: {
      gaikyo: [{ time: '16:00', title: '千歳線', honbun: '大雪の影響で、快速エアポートの一部列車に運休や<br>遅れが出ています。' }],
      senkuStatus: { airport: 1 }, senkuComments: [], areaComments: [],
      unkyuTrains: [{ name: '快速エアポート131号', sec: '新千歳空港 15:52 → 札幌' }],
      chienTrains: [{ name: '快速エアポート135号', sec: '新千歳空港 16:52 → 札幌', delay: '約40分遅れ' }] } };
    out.innerHTML = '<div class="notice warn">以下是範例畫面，資料是假的。真正的停駛、延誤清單格式官方沒有公開，遇到時可能長得不一樣。</div>' + rtHTML(sample, 'airport', E.jstDate(getNow()));
  }
  async function rtTest() {
    const out = $('rt-out'); if (!out) return;
    out.innerHTML = '<div class="notice">連線中…</div>';
    const t0 = Date.now();
    try {
      const j = await rtLoad();
      out.innerHTML = '<div class="notice">✔ 讀得到（' + (Date.now() - t0) + ' ms）<br>官方資料時間：' + esc(j.time || '') + '</div>' + rtHTML(j, 'airport', E.jstDate(getNow()));
    } catch (e) {
      out.innerHTML = '<div class="notice warn">✖ 讀不到（' + esc(e.message) + '）</div><a class="chip" href="' + RT_PAGES.airport + '" target="_blank" rel="noopener">開官方運行資訊 ↗</a>';
    }
  }
  /* ---------- 互動 ---------- */
  function act(el) {
    const a = el.getAttribute('data-act'), v = el.getAttribute('data-v');
    const cur = S.last && S.last.a && S.last.a.cur;
    if (['nav-budget','nav-budget-today','nav-budget-clear','nav-here','nav-done','nav-progress-reset'].includes(a)) {
      const day = (a === 'nav-budget-today' || a === 'nav-progress-reset') ? S.last.today : curDay();
      if (!day) return;
      if (a === 'nav-progress-reset') { setProgress(day, null); return; }
      const it = E.materialize(eff(day).day, planFor(day)).find(x => x.id === v);
      if (!it) return;
      if (a === 'nav-budget' || a === 'nav-budget-today') editRoute(day, it);
      else if (a === 'nav-budget-clear') clearRoute(day, it);
      else if (E.jstDate(getNow()) === day.date) {
        if (!root.confirm((a === 'nav-done' ? '標記已完成：' : '設定目前所在：') + it.t + '？此前行程不再計入剩餘時間。')) return;
        setProgress(day, { id: it.id, done: a === 'nav-done', at: getNow().getTime() });
      }
      return;
    }
    if (a === 'ext' || a === 'leave') {
      if (!cur || !(S.last.a.mode === 'adjust' || S.last.a.mode === 'free')) return;
      if (S.ext.id !== cur.id) S.ext = { id: cur.id, ext: 0, leaveNow: false };
      if (a === 'ext') { 
        if (S.last.a.manual) { S.ext.ext = Number(v); S.ext.until = getNow().getTime() + Number(v) * 60000; }
        else { S.ext.ext += Number(v); delete S.ext.until; }
        S.ext.leaveNow = false;
      }
      else { S.ext.leaveNow = !S.ext.leaveNow; if (S.ext.leaveNow) S.ext.ext = 0; }
      save('hk.ext', S.ext); render();
    } else if (a === 'reset') {
      S.ext = { id: null, ext: 0, leaveNow: false }; save('hk.ext', S.ext); render();
    } else if (a === 'copy') {
      const done = () => toast('已複製：' + v);
      if (root.navigator.clipboard && root.navigator.clipboard.writeText) root.navigator.clipboard.writeText(v).then(done, () => toast('複製失敗，請手動選取'));
      else toast('此瀏覽器不支援複製');
    } else if (a === 'sim-stop') { S.sim = null; drop('hk.sim'); S.tab = null; render(); }
    else if (a === 'simpos-stop') stopSimPos();
    else if (a === 'simpos-follow') followSimPos();
    else if (a === 'export-data') exportData();
    else if (a === 'open-settings') openSettings();
    else if (a === 'hard-reset') hardReset();
    else if (a === 'rt-test') rtTest();
    else if (a === 'pet') { el.classList.remove('jump'); void el.offsetWidth; el.classList.add('jump'); if (S.ux) S.ux.play('tick'); }
    else if (a === 'help-close') $('help').className = 'sheet';
    else if (a === 'help-sec') toggleHelpSec(+v);
    else if (a === 'phrase') { const q = v.split('|'); showPhrase(+q[0], +q[1]); }
    else if (a === 'say') { const q = v.split('|'); sayPhrase(+q[0], +q[1], +q[2] || 1); }
    else if (a === 'say-big') { speakJp(S.bigJp || '', 1); }
    else if (a === 'phrase-close') { stopSpeak(); $('phrase').className = 'phrase'; }
    else if (a === 'rt-demo') rtDemo();
    else if (a === 'rt') { const q = v.split('|'); rtCheck(q[0], q[1], q[2]); }
    else if (a === 'take-alt' || a === 'pick-alt') {
      const parts = v.split('|'), day = a === 'take-alt' && S.last.today ? S.last.today : curDay(), base = E.getPlan(day, planFor(day)).items.find(x => x.id === parts[0]);
      const alt = base && (base.alts || []).find(x => x.s === parts[1]);
      if (alt) takeAlt(parts[0], alt, day);
    }
    else if (a === 'delay' || a === 'delay-clear') {
      const q = v.split('|'), day = curDay(), it = E.materialize(eff(day).day, planFor(day)).find(x => x.id === q[0]);
      if (!it) return;
      if (a === 'delay') setDelay(it, parseInt(q[1], 10), day);
      else { const key = ekey('r', day.date, planFor(day), it.id), cur = (S.prepCtl.getEdits() || {})[key];
        if (cur && cur.label) S.prepCtl.edit(key, { s: addMin(cur.s, -cur.delay), e: addMin(cur.e, -cur.delay), label: cur.label });
        else S.prepCtl.edit(key, { reset: true });
        toast('已取消誤點'); }
    }
    else if (a === 'reset-alt') { const day = curDay(); S.prepCtl.edit(ekey('r', day.date, planFor(day), v), { reset: true }); toast('已改回原班次'); }
    else if (a === 'guide') { if (S.stCtl) S.stCtl.openGuide(v); }
    else if (a === 'board') { if (S.stCtl) S.stCtl.openBoard(S.tab); }
    else if (a === 'edit-item') openEditor('edit', v);
    else if (a === 'add-after') openEditor('add', v);
    else if (a === 'del-item') { if (S.ux && !S.ux.confirmTap(el, '再按一次刪除')) return; delItem(v); }
    else if (a === 'reset-item') resetItem(v);
    else if (a === 'reset-day') { if (S.ux && !S.ux.confirmTap(el, '再按一次還原')) return; resetDay(); }
    else if (a === 'ed-save') saveEditor();
    else if (a === 'ed-cancel') closeEditor();
    else if (a === 'ed-dur') { const x = $('ed-d'); x.value = Math.max(5, Math.min(600, (Number(x.value) || 0) + Number(v))); editPreview(); }
  }

  function startSim(local) {
    const t = new Date(local + ':00+09:00');
    if (isNaN(t.getTime())) { toast('請輸入有效的日期時間'); return; }
    S.sim = { base: t.getTime(), real: Date.now() };
    save('hk.sim', S.sim);
    S.ext = { id: null, ext: 0, leaveNow: false }; save('hk.ext', S.ext);
    S.tab = null; closeSettings(); render();
  }

  function openSettings() {
    const now = getNow();
    $('sim-input').value = E.jstDate(now) + 'T' + E.fmtTime(now);
    $('sim-presets').innerHTML = S.data.days.filter(d => d.demo).map(d =>
      '<button class="chip" data-sim="' + d.date + 'T' + d.demo + '">' + md(d.date) + ' ' + d.demo + '</button>').join('');
    $('simpos-presets').innerHTML = simPosPresets().map((x, i) => '<button class="chip" data-simpos="' + i + '">' + esc(x.label) + '</button>').join('');
    $('simpos-now').textContent = S.simPos ? '目前模擬：' + (S.simPos.label || '') + '（' + S.simPos.lat.toFixed(5) + ', ' + S.simPos.lng.toFixed(5) + '）' : '目前使用真實定位';
    $('checklist').innerHTML = ((S.data.trip.checklist) || []).map(c => '<li>' + esc(c) + '</li>').join('');
    $('data-stamp').textContent = '行程資料版本 ' + (S.data.trip.version || '-') + (familyCode() ? '（雲端，已用家庭代碼上鎖）' : '（這支手機）') + '　程式 ' + APP_VER;
    $('settings').className = 'sheet open';
  }
  // 一鍵重啟：清掉離線快取與舊版程式，重新從網路抓最新版。不動行程、行前清單、家庭代碼、改動紀錄。
  async function hardReset() {
    if (!root.confirm('清掉舊版快取並重新載入？\n（行程、行前清單、家庭代碼都會保留，需要網路）')) return;
    const msg = $('reset-msg'); msg.textContent = '清除中…';
    try {
      if (root.navigator.serviceWorker) {
        const regs = await root.navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(r => r.unregister()));
      }
      if (root.caches) { const ks = await root.caches.keys(); await Promise.all(ks.filter(k => k !== 'hk-tiles').map(k => root.caches.delete(k))); }
      msg.textContent = '下載最新版…';
      const files = ['./', 'engine.js', 'prep.js', 'station.js', 'ux.js', 'map.js', 'pixel.js', 'app.js', 'stations.json', 'sw.js'];
      await Promise.all(files.map(f => root.fetch(f, { cache: 'reload' }).catch(() => null)));
    } catch (e) { msg.textContent = '清除時遇到問題：' + e.message + '（仍會重新載入）'; }
    root.location.replace(root.location.pathname + '?r=' + Date.now());
  }

  function closeSettings() { $('settings').className = 'sheet'; }

  /* ---------- 模擬位置（出發前測試定位相關功能）----------
   * 開啟後 S.pos 固定為選的座標，真實定位暫停；狀態卡、地圖、附近店家、站內導引、帶我回飯店都照這個位置算。 */
  function parseLatLng(text) {
    const m = String(text || '').match(/(-?\d{1,3}(?:\.\d+)?)\s*[,，\s]\s*(-?\d{1,3}(?:\.\d+)?)/);
    if (!m) return null;
    const lat = Number(m[1]), lng = Number(m[2]);
    if (!(lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180)) return null;
    return { lat: lat, lng: lng };
  }
  function setSimPos(p, label) {
    if (S.watch != null && root.navigator.geolocation) { root.navigator.geolocation.clearWatch(S.watch); S.watch = null; }
    S.simPos = { lat: p.lat, lng: p.lng, label: label || '' };
    save('hk.simpos', S.simPos);
    S.pos = { lat: p.lat, lng: p.lng, acc: 20, sim: true };
    toast('📍 已模擬位置：' + (label || p.lat.toFixed(4) + ', ' + p.lng.toFixed(4)));
    closeSettings(); render();
  }
  function stopSimPos() {
    S.simPos = null; drop('hk.simpos'); S.pos = null;
    toast('已停止模擬位置，按 📍 可重新開啟真實定位'); render();
  }
  // 依目前（含模擬時間）正在進行或剛結束的行程，放到那一站的座標
  function followSimPos() {
    const now = getNow(), day = E.dayFor(S.data, now);
    if (!day) { toast('現在不在旅程日期內，請先設定模擬時間'); return; }
    const items = E.materialize(eff(day).day, planFor(day)).filter(x => x.lat != null && x.lng != null);
    let pick = null;
    items.forEach(x => { if (x.start.getTime() <= now.getTime()) pick = x; });
    if (!pick) pick = items[0];
    if (!pick) { toast('這天的行程沒有座標'); return; }
    setSimPos(pick, md(day.date) + ' ' + E.fmtTime(now) + '・' + shortPlace(pick));
  }
  function shortPlace(it) {
    const t = String(it.w || it.t || '').replace(/（.*$/, '').replace(/，.*$/, '').trim();
    return t.length > 14 ? t.slice(0, 13) + '…' : t;
  }
  function simPosPresets() {
    const seen = {}, out = [];
    const add = (lat, lng, label) => {
      if (lat == null || lng == null) return;
      const k = Number(lat).toFixed(3) + ',' + Number(lng).toFixed(3); if (seen[k]) return; seen[k] = 1;
      out.push({ lat: lat, lng: lng, label: label });
    };
    S.data.days.forEach(d => d.plans.forEach(p => p.items.forEach(it => {
      add(it.lat, it.lng, md(d.date) + ' ' + shortPlace(it));
    })));
    const st = (S.stations && S.stations.stations) || {};
    Object.keys(st).forEach(k => add(st[k].lat, st[k].lng, '🚉 ' + st[k].name + '站'));
    return out;
  }
  // 匯出目前手機裡的完整行程資料（行程＋行前清單＋站內導引＋日文站名），給 Claude 改版用
  function exportData() {
    const p = load('hk.trip', null);
    if (!p || !p.itinerary) { toast('這支手機還沒有行程資料'); return; }
    const out = JSON.parse(JSON.stringify(p));
    if (out.prep) delete out.prep.sync;
    const txt = JSON.stringify(out, null, 1), name = 'hokkaido-trip-' + E.jstDate(new Date()) + '.json';
    const file = root.File ? new root.File([txt], name, { type: 'application/json' }) : null;
    const nav = root.navigator;
    if (file && nav.canShare && nav.canShare({ files: [file] })) {
      nav.share({ files: [file], title: name }).catch(e => { if (e && e.name !== 'AbortError') fallback(); });
      return;
    }
    fallback();
    function fallback() {
      try {
        const url = root.URL.createObjectURL(new root.Blob([txt], { type: 'application/json' }));
        const a = doc.createElement('a'); a.href = url; a.download = name; doc.body.appendChild(a); a.click(); a.remove();
        root.setTimeout(() => root.URL.revokeObjectURL(url), 5000);
        toast('已下載 ' + name);
      } catch (e) {
        if (nav.clipboard && nav.clipboard.writeText) nav.clipboard.writeText(txt).then(() => toast('已複製全部資料（貼給 Claude 即可）'), () => toast('匯出失敗：' + e.message));
        else toast('匯出失敗：' + e.message);
      }
    }
  }

  function startGeo() {
    if (S.simPos) { toast('目前使用模擬位置；要用真實定位，請先按上方「回到真實定位」'); render(); return; }
    if (S.watch != null) { root.navigator.geolocation.clearWatch(S.watch); S.watch = null; S.pos = null; toast('已關閉定位'); render(); return; }
    if (!root.navigator.geolocation) { toast('這個瀏覽器不支援定位'); return; }
    S.watch = root.navigator.geolocation.watchPosition(p => {
      if (S.simPos) return;
      S.pos = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy }; render();
    }, err => { toast('定位失敗：' + err.message); S.watch = null; render(); }, { enableHighAccuracy: false, maximumAge: 30000, timeout: 20000 });
    toast('定位已開啟（只在 App 開著時有效）');
  }

  // 匯入：可以是完整的行程資料檔（含行前清單、站內導引對應、日文站名），也可以只有行程本身
  function importText(text) {
    const msg = $('import-msg');
    let d;
    try { d = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch (e) { msg.textContent = '不是有效的 JSON：' + e.message; return; }
    const full = d && d.itinerary ? d : { itinerary: d };
    const errs = E.validate(full.itinerary);
    if (errs.length) { msg.textContent = '格式有問題：' + errs.slice(0, 5).join('；'); return; }
    const p = mergePayload(full);
    S.data = usePayload(p); S.tab = null; S.choice = {}; save('hk.plan', S.choice);
    if (S.prep && S.prepCtl) S.prepCtl.autoSync();
    msg.textContent = '匯入成功' + (d.itinerary ? '（含行前清單與站內導引資料）' : '');
    $('import-text').value = ''; render(); toast('行程已更新');
    pushTrip(p).then(ok => { if (ok) toast('已同步到雲端，對方重新開啟就會更新'); }).catch(e => toast('雲端同步失敗：' + e.message));
  }
  function importData() { importText($('import-text').value); }
  function importFile(ev) {
    const f = ev.target.files && ev.target.files[0]; if (!f) return;
    const rd = new root.FileReader();
    rd.onload = () => { importText(rd.result); ev.target.value = ''; };
    rd.onerror = () => { $('import-msg').textContent = '讀不到這個檔案'; };
    rd.readAsText(f, 'utf-8');
  }

  function bind() {
    if (S.bound) return; S.bound = true;
    doc.addEventListener('click', ev => {
      const t = ev.target; if (!t || !t.closest) return;
      let el;
      if ((el = t.closest('[data-tab]'))) { setTab(el.getAttribute('data-tab')); return; }
      if ((el = t.closest('[data-ux]'))) { const k = el.getAttribute('data-ux'); S.ux.set(k, !S.ux.prefs()[k]); render(); return; }
      if ((el = t.closest('[data-ux-test]'))) { if (!S.ux.prefs().sound) { toast('請先打開音效'); return; } S.ux.play(el.getAttribute('data-ux-test')); return; }
      if ((el = t.closest('[data-plan]'))) {
        S.choice[el.getAttribute('data-date')] = el.getAttribute('data-plan'); save('hk.plan', S.choice);
        S.ext = { id: null, ext: 0, leaveNow: false }; save('hk.ext', S.ext); render(); return;
      }
      if ((el = t.closest('[data-sim]'))) { startSim(el.getAttribute('data-sim')); return; }
      if ((el = t.closest('[data-simpos]'))) { const x = simPosPresets()[+el.getAttribute('data-simpos')]; if (x) setSimPos(x, x.label); return; }
      if ((el = t.closest('[data-act]'))) { act(el); return; }
      if (t.closest('a')) return;
      if ((el = t.closest('.ttl[data-flip="1"]'))) {
        const row = el.closest('[data-row]'), k = row.getAttribute('data-row');
        el.classList.add('flipout');
        root.setTimeout(() => { S.flip[k] = !S.flip[k]; S.justFlip = k; render(); S.justFlip = null; if (S.ux) S.ux.play('tick'); }, 170);
        return;
      }
      if ((el = t.closest('[data-row]'))) { const k = el.getAttribute('data-row'); S.expanded[k] = !S.expanded[k]; if (S.expanded[k]) S.justOpened = k; render(); }
    });
    $('editor').addEventListener('input', editPreview);
    const mark = () => { S.userScrollAt = Date.now(); };
    root.addEventListener('touchmove', mark, { passive: true });
    root.addEventListener('wheel', mark, { passive: true });
    root.addEventListener('scroll', () => root.requestAnimationFrame(onScroll), { passive: true });
    $('gonow').addEventListener('click', () => { S.userScrollAt = 0; alignNow(true); });
    $('hero').addEventListener('click', ev => {
      if (ev.target.closest('[data-act]')) return;
      const h = doc.querySelector('header'); if (h.classList.contains('compact')) h.classList.toggle('peek');
    });
    $('btn-lang').addEventListener('click', () => { S.lang = S.lang === 'zh' ? 'jp' : 'zh'; save('hk.lang', S.lang); toast(S.lang === 'jp' ? '公車站名顯示日文' : '公車站名顯示中文'); render(); });
    $('btn-glove').addEventListener('click', () => { const on = S.ux.toggleGlove(); toast(on ? '🧤 手套模式：大按鈕、點擊吸附、左右滑換日' : '已關閉手套模式'); render(); });
    $('btn-board').addEventListener('click', () => { if (S.stCtl) S.stCtl.openBoard(S.tab); else toast('班次資料尚未載入'); });
    $('btn-settings').addEventListener('click', openSettings);
    $('btn-loc').addEventListener('click', startGeo);
    $('set-close').addEventListener('click', closeSettings);
    $('sim-start').addEventListener('click', () => { const v = $('sim-input').value; if (v) startSim(v); else toast('請先選日期時間'); });
    $('sim-stop').addEventListener('click', () => { S.sim = null; drop('hk.sim'); S.tab = null; closeSettings(); render(); });
    $('simpos-start').addEventListener('click', () => { const p = parseLatLng($('simpos-input').value); if (p) setSimPos(p, '自訂座標'); else toast('座標格式：緯度, 經度（例：43.0687, 141.3507）'); });
    $('simpos-stop').addEventListener('click', () => { closeSettings(); stopSimPos(); });
    $('import-btn').addEventListener('click', importData);
    $('import-file').addEventListener('change', importFile);
    $('btn-help').addEventListener('click', openHelp);
    $('import-reset').addEventListener('click', () => { if (!root.confirm('從這支手機移除行程與家庭代碼？之後要重新輸入代碼才看得到。')) return; drop('hk.trip'); drop('hk.data'); drop('hk.sync'); root.location.reload(); });
    doc.addEventListener('visibilitychange', () => { if (!doc.hidden) { render(); wxLoad(); if (S.prepCtl) S.prepCtl.autoSync(); } });
  }

  function boot(data) {
    S.data = data;
    S.simPos = load('hk.simpos', null);
    if (S.simPos && !(typeof S.simPos.lat === 'number' && typeof S.simPos.lng === 'number')) S.simPos = null;
    if (S.simPos) S.pos = { lat: S.simPos.lat, lng: S.simPos.lng, acc: 20, sim: true };
    S.choice = load('hk.plan', {}); S.sim = load('hk.sim', null); S.ext = load('hk.ext', { id: null, ext: 0, leaveNow: false });
    if (S.prep && root.Prep && !S.prepCtl) {
      S.prepCtl = root.Prep.attach({
        doc: doc, el: () => $('prepview'), prep: () => S.prep,
        today: () => E.jstDate(getNow()), start: () => S.data.trip.start, now: () => new Date(),
        load: load, save: save, toast: toast, onChange: () => render(),
        fx: {
          toggled: (el, done, complete, secEl) => {
            if (!S.ux) return;
            S.ux.pop(el); S.ux.play(done ? (complete ? 'party' : 'done') : 'undo');
            if (complete && secEl) { secEl.classList.add('complete'); const r = el.getBoundingClientRect(); S.ux.confetti(r.left + r.width / 2, r.top + r.height / 2); }
          },
          confirm: (el, label) => !S.ux || S.ux.confirmTap(el, label)
        }, fetch: PREVIEW ? () => Promise.reject(new Error('測試版禁止家庭同步')) : root.fetch.bind(root),
        setTimeout: root.setTimeout.bind(root), clearTimeout: root.clearTimeout.bind(root),
        copy: t => (root.navigator.clipboard && root.navigator.clipboard.writeText) ? root.navigator.clipboard.writeText(t) : Promise.reject(new Error('unsupported'))
      });
      S.prepCtl.autoSync();
    }
    if (root.UX && !S.ux) {
      S.ux = root.UX.init({ doc: doc, swipeArea: doc.querySelector('main'), onSwipe: dir => {
        const L = tabList(), i = L.indexOf(S.tab), n = L[i + dir];
        if (n) setTab(n); else if (S.ux) S.ux.play('undo');
      } });
    }
    if (S.stations && root.Station && !S.stCtl) {
      S.stCtl = root.Station.init({
        doc: doc, data: () => S.data, stations: S.stations, fx: n => { if (S.ux) S.ux.play(n); }, getNow: getNow, toast: toast, getPos: () => S.pos,
        tabDate: () => (S.data.days.some(d => d.date === S.tab) ? S.tab : E.jstDate(getNow())),
        items: date => { const d = S.data.days.find(x => x.date === date); return d ? E.materialize(eff(d).day, planFor(d)) : []; },
        lang: () => S.lang,
        openItem: (date, id) => { S.tab = date; S.expanded[date + '/' + id] = true; S.justOpened = date + '/' + id; render(); }
      });
    }
    if (root.HKMap && !S.map) {
      S.map = root.HKMap.init({
        doc: doc, getModel: mapModel, allPoints: mapAllPoints, toast: toast,
        navUrl: pt => mapsUrl({ q: pt.q, mode: pt.mode }),
        copy: t => { const ok = () => toast('已複製：' + t); if (root.navigator.clipboard && root.navigator.clipboard.writeText) root.navigator.clipboard.writeText(t).then(ok, () => toast('複製失敗，請手動選取')); else toast('這個瀏覽器不能複製'); },
        wantGeo: () => { if (S.simPos) { render(); return; } if (S.watch == null) startGeo(); },
        onOpen: () => { S.mapDay = null; },
        lodging: mapLodging, anchors: mapAnchors, showBig: showBig,
        setDay: d => { S.mapDay = d; if (S.map) S.map.refresh(); }
      });
    }
    bind(); render(); S.doneReady = true; wxLoad();
    if (!S.timer) S.timer = root.setInterval(render, 20000);
  }

  /* ---------- 雲端行程（用家庭代碼上鎖）----------
     行程、行前清單與站內導引對應存在 Firestore 的 trips/{家庭代碼}_trip；
     沒有代碼的人只看得到鎖定畫面。讀到後快取在這支手機（hk.trip），之後可離線使用。 */
  const CLOUD = { pid: 'hokkaido-trip-8507d', key: 'AIzaSyAP_WLEeJZzSd78OUYqHgXP9yKIUgqA-CA' };
  const CODE_RE = /^[A-Za-z0-9_-]{20,58}$/;
  function tripUrl(code, write) {
    return 'https://firestore.googleapis.com/v1/projects/' + CLOUD.pid + '/databases/(default)/documents/trips/' + code + '_trip?' +
      (write ? 'updateMask.fieldPaths=data&' : '') + 'key=' + encodeURIComponent(CLOUD.key);
  }
  async function cloudGet(code) {
    const r = await root.fetch(tripUrl(code, false));
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('讀取失敗（' + r.status + '）');
    const j = await r.json(), raw = j && j.fields && j.fields.data && j.fields.data.stringValue;
    return raw ? JSON.parse(raw) : null;
  }
  async function cloudPut(code, payload) {
    const r = await root.fetch(tripUrl(code, true), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { data: { stringValue: JSON.stringify(payload) } } })
    });
    if (!r.ok) throw new Error('寫入失敗（' + r.status + '）');
  }
  function familyCode() { if (PREVIEW) return null; const s = load('hk.sync', null); return s && s.code && CODE_RE.test(s.code) ? s.code : null; }
  function validPayload(p) { return p && p.itinerary && E.validate(p.itinerary).length === 0; }
  async function bundled() { return null; } // 行程不再放在公開倉庫，只存在雲端與手機
  // 雲端與手機快取比對：較新的一方勝出；雲端沒有而手機有，就上傳（第一次上鎖）
  async function syncTrip(code, local) {
    const cloud = await cloudGet(code);
    if (cloud && validPayload(cloud) && (!local || (cloud.ts || 0) >= (local.ts || 0))) return { payload: cloud, uploaded: false };
    if (local && validPayload(local)) { const p = Object.assign({}, local, { ts: local.ts || Date.now() }); await cloudPut(code, p); return { payload: p, uploaded: true }; }
    return { payload: null, uploaded: false };
  }
  function usePayload(p) {
    save('hk.trip', p);
    S.prep = p.prep || null;
    if (S.prep) { if (PREVIEW) delete S.prep.sync; else S.prep.sync = { pid: CLOUD.pid, key: CLOUD.key }; }
    if (S.stations) { S.stations.trips = p.trips || {}; S.stations.jp = p.jp || {}; }
    return p.itinerary;
  }
  function showLock(msg) {
    $('lock').className = 'lock open';
    if (root.Pixel) doc.querySelector('.lock-ico').innerHTML = root.Pixel.svg('penguin', 5);
    $('lock-msg').textContent = msg || '';
    const s = load('hk.sync', null); if (s && s.code) $('lock-code').value = s.code;
  }
  async function unlock() {
    if (PREVIEW) return;
    const code = ($('lock-code').value || '').trim();
    if (!CODE_RE.test(code)) { $('lock-msg').textContent = '家庭代碼是 20～58 個英數字元（可含 - 或 _）。'; return; }
    $('lock-msg').textContent = '讀取中…';
    try {
      const r = await syncTrip(code, await bundled());
      if (!r.payload) { $('lock-msg').textContent = '這組家庭代碼沒有行程資料，請確認有沒有打錯。'; return; }
      const sync = Object.assign({}, load('hk.sync', {}) || {}, { pid: CLOUD.pid, key: CLOUD.key, code: code, on: true });
      save('hk.sync', sync);
      $('lock').className = 'lock';
      boot(usePayload(r.payload));
      if (r.uploaded) toast('已把行程存到雲端，之後用家庭代碼才看得到');
    } catch (e) { $('lock-msg').textContent = '連不上雲端：' + e.message + '。請在有網路時再試。'; }
  }
  // 匯入新的行程 JSON 後，同步上傳（有家庭代碼時）
  function mergePayload(extra) {
    const cur = load('hk.trip', null) || {};
    return {
      itinerary: extra.itinerary || cur.itinerary || S.data,
      prep: extra.prep || cur.prep || S.prep,
      trips: extra.trips || cur.trips || (S.stations && S.stations.trips) || null,
      jp: extra.jp || cur.jp || (S.stations && S.stations.jp) || null,
      ts: Date.now()
    };
  }
  async function pushTrip(p) {
    const code = familyCode(); if (!code) return false;
    await cloudPut(code, p); return true;
  }

  async function start() {
    try { const r = await root.fetch('stations.json'); if (r.ok) S.stations = await r.json(); } catch (e) { S.stations = null; }
    $('lock-go').addEventListener('click', unlock);
    $('lock-code').addEventListener('keydown', ev => { if (ev.key === 'Enter') unlock(); });
    if ('serviceWorker' in root.navigator) root.navigator.serviceWorker.register('sw.js').catch(() => {});
    const code = familyCode();
    const cached = load('hk.trip', null);
    if (validPayload(cached)) {
      boot(usePayload(cached));
      if (code) syncTrip(code, cached).then(r => {
        if (r.payload && (r.payload.ts || 0) > (cached.ts || 0)) { S.data = usePayload(r.payload); render(); toast('行程已從雲端更新'); }
      }).catch(() => { /* 離線時沿用手機裡的版本 */ });
      return;
    }
    if (code) {
      try { const r = await syncTrip(code, await bundled()); if (r.payload) { boot(usePayload(r.payload)); if (r.uploaded) toast('已把行程存到雲端'); return; } }
      catch (e) { showLock('連不上雲端，請在有網路時開啟。'); return; }
    }
    if (PREVIEW) {
      showLock('測試版：請從正式 App 匯出 JSON，在這裡匯入。無法寫入正式家庭雲端。');
      $('lock-code').style.display = 'none';
      $('lock-go').style.display = 'none';
      const picker = doc.createElement('input');
      picker.type = 'file'; picker.accept = '.json,application/json';
      picker.style.cssText = 'display:block;width:100%;margin:16px 0;font-size:16px';
      $('lock-msg').before(picker);
      picker.addEventListener('change', async () => {
        try {
          const file = picker.files[0]; if (!file) return;
          const d = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
          const p = d && d.itinerary ? d : { itinerary: d };
          const errs = E.validate(p.itinerary);
          if (errs.length) throw Error(errs.slice(0, 5).join('；'));
          $('lock').className = 'lock'; boot(usePayload(p));
        } catch (e) { $('lock-msg').textContent = '匯入失敗：' + e.message; }
      });
      return;
    }
    showLock();
  }

  root.App = { boot, render, S, start };
  if (!root.__TEST__) { if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start); else start(); }
})(typeof window !== 'undefined' ? window : globalThis);
