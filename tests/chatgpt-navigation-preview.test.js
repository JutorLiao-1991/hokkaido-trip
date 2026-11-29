/* Run: node tests/chatgpt-navigation-preview.test.js */
const assert = require('node:assert/strict');
const E = require('../engine.js');
const day = { date:'2027-01-18', plans:[{id:'main',items:[
  {id:'C01',k:'flex',s:'08:00',e:'09:00',t:'東急退房'},
  {id:'C01A',k:'move',s:'09:00',e:'09:35',t:'Vessel 寄放'},
  {id:'C02',k:'move',s:'09:35',e:'10:00',t:'美月櫻報到',c:10},
  {id:'C03',k:'fixed',s:'10:00',e:'11:30',t:'和服'}
]}]};
const items = E.materialize(day,'main');
const at = t => E.toDate(day.date,t);
// C02 is deliberately a hypothetical navigation estimate, not measured.
const routes = {C01A:{nav:9,service:8,buffer:7}, C02:{nav:9,service:5,buffer:6}};
const done = (id,t) => ({id,done:true,at:+at(t)});
const analyze = (t,opts={}) => E.analyze(items,day,at(t),opts);
let a=analyze('08:55');
assert.equal(E.fmtTime(a.comfortLeave),'09:00'); assert.equal(a.needed,50);
a=analyze('08:55',{routes,progress:done('C01','08:55')});
assert.equal(a.stayComfort,21); assert.equal(a.needed,31); assert.equal(a.routeCount,2);
a=analyze('09:20',{routes,progress:done('C01A','09:20')});
assert.equal(a.stayComfort,20); assert.equal(E.fmtTime(a.latestLeave),'09:46'); assert.equal(a.next.id,'C02');
a=analyze('09:21',{routes,progress:done('C01A','09:20'),until:+at('09:35')});
assert.equal(E.fmtTime(a.newEnd),'09:35'); assert.equal(a.slackComfort,5);
a=analyze('09:41',{routes,progress:done('C01A','09:20')});
assert.equal(a.status,'yellow'); assert.equal(a.stayLatest,5);
a=analyze('09:47',{routes,progress:done('C01A','09:20')});
assert.equal(a.status,'red');
a=analyze('09:20',{routes:{C02:{nav:-1,service:5,buffer:6}},progress:done('C01A','09:20')});
assert.equal(a.unknownMoves,1); assert.equal(a.planned,25);
console.log('7 navigation preview regression scenarios passed');
