// node tests/fx.test.js
const F = require('../fx.js'), assert = require('assert');
const near = (a, b, e) => assert(Math.abs(a - b) < (e || 0.01), a + ' ≠ ' + b);
const cards = F.normCards(null);

// 稅
assert.equal(F.jpyPaid(1000, 'in'), 1000);
assert.equal(F.jpyPaid(1000, 'ex10'), 1100);
assert.equal(F.jpyPaid(999, 'ex8'), 1078);           // 1078.92 捨去
assert.equal(F.refundJpy(5000, 'ex10'), 500);
assert.equal(F.refundJpy(4999, 'ex10'), 0);
assert.equal(F.refundJpy(5500, 'in'), 0);

// 一筆 ¥10,000，匯率 0.2 → 消費 NT$2,000
const o = { jpy: 10000, rate: 0.2, tags: {}, used: {} };
const dbs = F.quote(cards.find(c => c.id === 'dbs'), o);
near(dbs.fee, 30); near(dbs.total, 2030); near(dbs.rebate, 100); near(dbs.net, 1930); near(dbs.pct, 5);
const jiho = F.quote(cards.find(c => c.id === 'jiho'), o);         // 2.5% + 前月滿3萬 1%（Apple Pay 沒勾）
near(jiho.rebate, 70);
const jihoAP = F.quote(cards.find(c => c.id === 'jiho'), Object.assign({}, o, { tags: { applepay: true } }));
near(jihoAP.rebate, 100);
const jx = F.quote(cards.find(c => c.id === 'jx'), o);
assert.equal(jx.miles, 200); near(jx.milesTwd, 80); near(jx.net, 1950);
// 雙幣卡用自己換的匯率
const kuma = F.quote(cards.find(c => c.id === 'kuma'), Object.assign({}, o, { myRate: 0.19, tags: { kuma: true } }));
near(kuma.spend, 1900); near(kuma.total, 1928.5); near(kuma.rebate, 1900 * 0.085);

// 上限：星展加碼每月 600，已拿 580 → 只剩 20
const capped = F.quote(cards.find(c => c.id === 'dbs'), Object.assign({}, o, { used: { 'dbs.jp': 580 } }));
near(capped.rebate, 20 + 20); assert.equal(capped.capped.length, 1);

// 依實付排序：最划算在前
const all = F.quoteAll(cards, o);
for (let i = 1; i < all.length; i++) assert(all[i - 1].net <= all[i].net);

// 累計本月加碼
const now = new Date('2027-01-18T03:00:00Z');
const log = [{ ts: Date.parse('2027-01-17T05:00:00Z'), card: 'dbs', bonus: { jp: 300 } }, { ts: Date.parse('2027-01-18T01:00:00Z'), card: 'dbs', bonus: { jp: 120 } }, { ts: Date.parse('2026-12-31T10:00:00Z'), card: 'dbs', bonus: { jp: 999 } }];
assert.deepEqual(F.usedCaps(log, now), { 'dbs.jp': 420 });

// 匯率來源
assert.equal(F.parseRate({ rates: { TWD: 0.2051 } }), 0.2051);
assert.equal(F.parseRate({ jpy: { twd: 0.205 } }), 0.205);
assert.equal(F.parseRate({}), null);

// 壞設定擋掉、空的還原預設
assert.equal(F.normCards([{ id: 'BAD ID' }]).length, cards.length);
const c2 = F.normCards([{ id: 'x1', name: 'A', base: 999, fee: -1, bonus: [{ id: 'b', pct: 3, cap: 100, when: 'ask', tag: 'nope' }] }]);
const x1 = c2.find(c => c.id === 'x1'); assert.equal(x1.base, 30); assert.equal(x1.fee, 0); assert.equal(x1.bonus[0].tag, ''); assert.equal(c2.length, cards.length + 1);
// Richart 補進舊設定
const old = [{ id: 'jiho', name: '聯邦吉鶴卡', base: 2.5 }];
assert(F.normCards(old).some(c => c.id === 'richart'));
near(F.quote(cards.find(c => c.id === 'richart'), o).rebate, 66);

// 結帳週期：結帳日 15 號 → 1/18 在 1/16–2/15 這期；1/10 在 12/16–1/15
const TW = 8 * 3600e3, d = s => Date.parse(s + 'T00:00:00+08:00');
assert.equal(F.periodStart(new Date(d('2027-01-18') + 3600e3), 15), d('2027-01-16'));
assert.equal(F.periodStart(new Date(d('2027-01-10') + 3600e3), 15), d('2026-12-16'));
assert.equal(F.periodEnd(d('2027-01-16'), 15), d('2027-02-15'));
assert.equal(F.periodStart(new Date(d('2027-01-18')), 0), d('2027-01-01'));
assert.equal(F.periodEnd(d('2027-02-01'), 0), d('2027-02-28'));
assert.equal(F.periodStart(new Date(d('2027-03-05')), 31), d('2027-03-01'));   // 2 月結帳日 28 號
// 依結帳日累計：dbs 結帳日 15 號，1/15 那筆屬於上一期
const cy = F.normCards(null).map(c => Object.assign(c, { cycle: c.id === 'dbs' ? 15 : 0 }));
const lg = [{ ts: d('2027-01-15') + 5 * 3600e3, card: 'dbs', bonus: { jp: 100 } }, { ts: d('2027-01-17') + 5 * 3600e3, card: 'dbs', bonus: { jp: 50 } }, { ts: d('2027-01-03'), card: 'jiho', bonus: { ap: 30 } }];
assert.deepEqual(F.usedCaps(lg, new Date(d('2027-01-18')), cy), { 'dbs.jp': 50, 'jiho.ap': 30 });

// 計量圈
const jc = cards.find(c => c.id === 'jiho');
const g1 = F.gauge(jc, { 'jiho.ap': 100 }, F.quote(jc, Object.assign({}, o, { tags: { applepay: true }, used: { 'jiho.ap': 100 } })));
assert.equal(g1.total, 800); assert.equal(g1.left, 700); near(g1.use, 50);
assert.equal(F.gauge(cards.find(c => c.id === 'jx'), {}, null).unlimited, true);
assert.equal(F.gauge(cards.find(c => c.id === 'dbs'), { 'dbs.jp': 9999 }, null).left, 0);
console.log('fx ok');
