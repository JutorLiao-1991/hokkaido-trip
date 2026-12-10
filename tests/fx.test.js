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
assert.equal(c2[0].base, 30); assert.equal(c2[0].fee, 0); assert.equal(c2[0].bonus[0].tag, '');
console.log('fx ok');
