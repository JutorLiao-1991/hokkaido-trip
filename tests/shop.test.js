// node tests/shop.test.js
const S = require('../shop.js'), assert = require('assert');

// 距離與範圍
const otaru = { lat: 43.1977, lng: 140.9937 }, canal = { lat: 43.1996, lng: 140.9945 }, sapporo = { lat: 43.0687, lng: 141.3507 };
assert(Math.abs(S.distM(otaru, sapporo) - 32000) < 3000);
assert.equal(S.snapR(180), 200); assert.equal(S.snapR(700), 500); assert.equal(S.snapR(800), 1000); assert.equal(S.snapR(20000), 8000);
assert.equal(S.radiusFromBox(['43.1977', '43.1980', '140.9935', '140.9940']), 200);                 // 一家店
assert.equal(S.radiusFromBox(['43.05', '43.35', '140.75', '141.25']), 8000);                       // 整個小樽市
assert.equal(S.radiusFromBox(null), 500);
assert.equal(S.fmtDist(234), '230 公尺'); assert.equal(S.fmtDist(2345), '2.3 公里'); assert.equal(S.fmtR(1000), '1 公里');

// 新增、修改、合併
let st = S.put({}, 'sa1b2', { t: '六花亭', pl: '小樽', lat: otaru.lat, lng: otaru.lng, r: 3000, ph: 'pabc1' }, 100);
st = S.put(st, 'sc3d4', { t: '薯條三兄弟', pl: '' }, 110);
assert.equal(S.items(st).length, 2); assert.equal(S.pendingCount(st), 2);
assert.equal(st.i.sc3d4.lat, undefined);
const other = S.put(st, 'sa1b2', { v: true }, 200);           // 另一支手機標買到
const mine = S.put(st, 'sc3d4', { n: '要大盒' }, 150);         // 這支手機加備註
const m = S.merge(mine, other);
assert.equal(m.i.sa1b2.v, true); assert.equal(m.i.sc3d4.n, '要大盒');
assert(S.same(S.merge(other, mine), m));
// 清除地點
const noLoc = S.put(st, 'sa1b2', { lat: null }, 300); assert.equal(noLoc.i.sa1b2.lat, undefined); assert.equal(noLoc.i.sa1b2.r, undefined);
// 刪除＝留下墓碑，合併時不會被舊資料救回來
const del = S.put(st, 'sc3d4', { del: true }, 400);
assert.equal(S.items(S.merge(del, st)).length, 1);
// 壞資料擋掉
const bad = S.norm({ i: { 'x y': { t: 'a', ts: 1 }, sok12: { t: '<b>', ts: 1, ph: '../x', lat: 999, lng: 1 } } });
assert.deepEqual(Object.keys(bad.i), ['sok12']); assert.equal(bad.i.sok12.ph, ''); assert.equal(bad.i.sok12.lat, undefined);

// 附近
assert.deepEqual(S.nearby(st, canal).map(x => x.id), ['sa1b2']);
assert.deepEqual(S.nearby(st, sapporo), []);
assert.deepEqual(S.nearby(other, canal), []);               // 買到了就不算

// 進出範圍提醒
const T0 = 1e12;
let r = S.track({}, st, canal, T0); assert.deepEqual(r.fire, ['sa1b2']);
r = S.track(r.mem, st, canal, T0 + 60000); assert.deepEqual(r.fire, []);                    // 一直在範圍內，不重複跳
r = S.track(r.mem, st, canal, T0 + S.REALERT_MS + 1); assert.deepEqual(r.fire, ['sa1b2']);  // 兩小時後再提醒
const edge = { lat: otaru.lat + 0.0300, lng: otaru.lng };                                    // 約 3.3 公里：超出 3 公里但沒超過 1.25 倍
let q = S.track({ sa1b2: { in: true, at: T0 } }, st, edge, T0 + 1000); assert.equal(q.mem.sa1b2.in, true);
q = S.track(q.mem, st, sapporo, T0 + 2000); assert.equal(q.mem.sa1b2.in, false);           // 真的離開
q = S.track(q.mem, st, canal, T0 + 3000); assert.deepEqual(q.fire, ['sa1b2']);              // 再回來就再提醒
assert.deepEqual(S.track(q.mem, other, canal, T0 + 4000).mem, {});                           // 買到了就清掉

// 地名搜尋結果
const nom = S.parseNominatim([{ lat: '43.1990', lon: '140.9950', name: '北一硝子三号館', display_name: '北一硝子三号館, 堺町, 小樽市, 後志総合振興局, 北海道, 047-0027, 日本', boundingbox: ['43.1989', '43.1991', '140.9949', '140.9951'] }]);
assert.equal(nom[0].name, '北一硝子三号館'); assert.equal(nom[0].sub, '堺町・小樽市'); assert.equal(nom[0].r, 200);
const gsi = S.parseGsi([{ geometry: { coordinates: [140.99, 43.19] }, properties: { title: '北海道小樽市' } }, { geometry: { coordinates: [139.7, 35.6] }, properties: { title: '東京都' } }]);
assert.equal(gsi.length, 1); assert.equal(gsi[0].r, 1000);
assert(S.zFor(200, 43, 340) > S.zFor(8000, 43, 340));
console.log('shop ok');
