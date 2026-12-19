import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const ts=createRequire(import.meta.url)("typescript");
function load(file){
  const exports={};
  const src=readFileSync(new URL("../lib/"+file+".ts",import.meta.url),"utf8");
  new Function("exports",ts.transpile(src,{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}))(exports);
  return exports;
}
const {leaveCalendar,leaveRange,availableShifts,applyApprovedLeave,startOfRosterWeek,treatment,payrollLeave}=load("approvedLeave");
const {loadByWeek,summary}=load("performanceHours");
const week={from:"2026-12-19",to:"2026-12-25"};
const row={id:"1",type:"Leave",uid:"a",status:"Approved",requestType:"Annual",from:week.from,to:week.from};
const standard=[{code:"M",start:"09:00",end:"17:00"}];
const schedule={a:Object.fromEntries(["Saturday","Sunday","Monday","Tuesday","Wednesday"].map(d=>[d,standard]))};
const base={firstDay:6,people:[{id:"a",paid:40},{id:"b",paid:40}],capacity:[],jobs:[],
  groups:[{code:"company",ids:["a","b"],people:2,paid:80},{code:"other",people:10,ids:null,paid:400}]};
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-7,a+" expected "+b);
const model=(approvals=[row],plan=schedule)=>leaveCalendar({schedule:plan,approvals});
const changed=(cal,source=base,span=week)=>applyApprovedLeave(source,cal,span);

test("only final, active leave counts and cancellation restores the original data",()=>{
  for(const extra of [{status:"Pending"},{status:"Rejected"},{status:"Cancelled"},{cancelledAt:1},{deletedAt:1},{reversedAt:1},{type:"Schedule"},{type:"Missed Clock"}]){
    const c=model([{...row,...extra}]);
    assert.equal(c.day("a",week.from),undefined);
    assert.equal(changed(c),base);
  }
  assert.equal(model([{...row,status:"Cancelled"},row]).has("a"),false);
  assert.equal(model([row,{...row,status:"Cancelled"}]).has("a"),false);
  assert.equal(leaveRange({...row,to:"2026-02-31"}),null);
  assert.equal(leaveRange({...row,startTime:"14:00"}),null);
  assert.equal(leaveRange({...row,startTime:"14:00",endTime:"13:30"}),null);
});

test("40 hours over five equal shifts becomes 32 for either pay treatment without adding work",()=>{
  for(const leavePay of ["Paid","Unpaid","Review"]){
    const cal=model([{...row,leavePay}]);
    const data=changed(cal);
    near(data.people[0].paid,32);
    near(data.people[0].leaveHours,8);
    near(data.groups[0].paid,72);
    assert.equal(data.groups[1].paid,400);
    assert.equal(data.people[1],base.people[1]);
    assert.deepEqual(availableShifts(standard,cal.day("a",week.from)),[]);
    assert.equal(standard.length,1);
    assert.equal(data.jobs,base.jobs);
    const s=summary(data.people,[],[],week);
    near(s.paid,72);assert.equal(s.earned,0);assert.equal(s.presence,0);
    near(loadByWeek(data.people,[],[],[],week,6)[0].capacity,72);
    assert.equal(base.people[0].paid,40);
  }
});

test("overlap, duplicate approvals and mixed pay are counted once per employee and day",()=>{
  const cal=model([row,row,{...row,id:"2",leavePay:"Paid",to:"2026-12-20"}]);
  const days=cal.range("a",week);
  assert.equal(days.length,2);
  assert.equal(days[0].pay,"Review");assert.equal(days[1].pay,"Paid");
  near(changed(cal).people[0].paid,24);
  assert.deepEqual(cal.range("a",{from:"2026-12-20",to:"2026-12-22"}).map(d=>d.date),["2026-12-20"]);
});

test("partial leave clips shifts at both boundaries and merges overlapping legacy requests",()=>{
  const cal=model([{...row,startTime:"10:00",endTime:"12:00"},
    {...row,id:"2",requestType:"Hours",startDate:row.from,endDate:row.to,from:"11:00",to:"13:00"}]);
  const d=cal.day("a",row.from);
  assert.equal(d.away,180);
  assert.deepEqual(availableShifts(standard,d).map(s=>[s.start,s.end]),[["09:00","10:00"],["13:00","17:00"]]);
  near(changed(cal).people[0].paid,37);
  near(changed(model([{...row,startTime:"07:00",endTime:"09:00"}])).people[0].paid,40);
  near(changed(model([{...row,startTime:"16:00",endTime:"22:00"}])).people[0].paid,39);
});

test("off days, proportional shifts, a full week and a manual ceiling",()=>{
  near(changed(model([{...row,from:week.to,to:week.to}])).people[0].paid,40);
  near(changed(model([{...row,...week}])).people[0].paid,0);
  const plan={a:{Saturday:standard,Sunday:[{start:"09:00",end:"13:00"}]}};
  near(changed(model([row],plan)).people[0].paid,40/3);
  for(const override of [0,28,32,36]){
    const data=changed(model(),{...base,people:[{id:"a",paid:override}],capacity:[{person:"a",starts:week.from,single_week:true,hours:override}]});
    near(data.people[0].paid,Math.min(32,override));
    near(data.people[0].availableOn(week.from),0);
  }
});

test("no template uses Saturday–Thursday and splits a cross-period absence correctly",()=>{
  assert.equal(startOfRosterWeek(week.to),week.from);
  const cal=model([{...row,from:"2026-12-24",to:"2026-12-26"}],{});
  const p=changed(cal).people[0];
  near(p.leaveHours,40/6);near(p.paid,40*5/6);assert.ok(p.leaveFallback);
  near(p.availableOn("2026-12-26"),0);near(p.availableOn("2026-12-25"),0);
  near(loadByWeek([p],[],[],[],{from:week.from,to:"2027-01-01"},6)[1].capacity,p.paid);
  near(changed(model([{...row,startTime:"11:00",endTime:"13:30"}],{})).people[0].paid,37.5);
  near(changed(model([{...row,from:week.to,to:week.to}],{})).people[0].paid,40);
  near(changed(model([{...row,to:week.to}],{})).people[0].paid,0);
});

test("accounting uses exact unique email links only and never exposes reasons or changes salaries",()=>{
  assert.equal(treatment({requestType:"Unpaid",leavePay:"Paid"}),"Unpaid");
  assert.equal(treatment(row),"Review");
  const staff=[{id:"a",name:"Test",email:"A@example.invalid"}];
  const people=[{full_name:"Test",email:"a@example.invalid",employee_no:"21",base_salary:100}];
  const cal=model([{...row,...week,reason:"private",requestType:"Unpaid"}]);
  const span={from:"2026-12-20",to:"2026-12-21"};
  const rows=payrollLeave(cal,staff,people,span);
  assert.equal(rows.length,2);
  assert.equal(rows[0].pay,"Unpaid");assert.equal(rows[0].number,"21");
  assert.doesNotMatch(JSON.stringify(rows),/private|base_salary|example.invalid/);
  assert.equal(people[0].base_salary,100);
  for(const directory of [[],[...people,...people],[{...people[0],email:"b@example.invalid"}]]){
    const unresolved=payrollLeave(cal,staff,directory,week)[0];
    assert.equal(unresolved.check,"Check employee link");assert.equal(unresolved.number,undefined);
  }
});
