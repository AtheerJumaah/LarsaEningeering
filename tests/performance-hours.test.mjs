import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const require=createRequire(import.meta.url);
const ts=require("typescript");
const code=ts.transpile(readFileSync(new URL("../lib/performanceHours.ts",import.meta.url),"utf8"),{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS});
const api={};
new Function("exports",code)(api);
const {periodOf,summary,staffing,checks,timing,loadByWeek,trend,pct}=api;
const span={from:"2026-12-12",to:"2026-12-18"};
const roster=[{id:"a",paid:40},{id:"b",paid:40}];
const job={person:"a",planned:span.from,due:"2026-12-16",submitted:"2026-12-15",finished:"2026-12-15",rounds:1,status:"approved",credit:20,budget:20};
test("periods align with the chosen weekday across years, leap months and quarters",()=>{
  assert.deepEqual(periodOf(span.to,"Week",6),span);
  assert.deepEqual(periodOf("2027-01-01","Week",1),{from:"2026-12-28",to:"2027-01-03"});
  assert.equal(periodOf("2028-02-12","Month",6).to,"2028-02-29");
  assert.equal(periodOf("2026-11-25","Quarter",6).from,"2026-10-01");
  assert.equal(periodOf(span.from,"Year",6).to,"2026-12-31");
});
test("20 + 10 + 10 fills capacity. Only approved hours count, never substituted by budget",()=>{
  const jobs=[job,{...job,credit:0,budget:10},{...job,status:"claimed",credit:null,finished:null,budget:10}];
  const s=summary([roster[0]],jobs,[{uid:"a",date:span.to,hours:37,presenceHours:40,breakHours:3}],span);
  assert.deepEqual([s.paid,s.assigned,s.presence,s.breaks,s.net,s.earned,s.pending,s.delta,s.weekly],[40,40,40,3,37,20,10,0,20]);
  assert.equal(pct(s.earned,s.paid),50);
  assert.equal(pct(10,0),null);
});
test("A 50h / 30h split requires redistribution even though the team total is 80",()=>{
  const jobs=[{...job,budget:50},{...job,person:"b",budget:30}];
  const s=staffing(roster,jobs,[],span);
  assert.deepEqual([s.gap,s.rebalance,s.free,s.excess,s.full],[0,10,10,10,1]);
});
test("Incoming 8h allocated 5 + 3 never counts twice. Withdrawn assignments leave capacity",()=>{
  const i={planned:span.from,budget:8,remaining:3};
  const jobs=[{...job,budget:5},{...job,status:"cancelled"}];
  const s=staffing(roster,jobs,[i],span);
  assert.equal(s.demand,8);assert.equal(s.gap,72);
  assert.equal(staffing(roster,[...jobs,{...job,budget:3}],[{...i,remaining:0}],span).demand,8);
});
test("milestone billed when completed, not when planned. Error, delivery and checks are independent",()=>{
  const a={...job,finished:"2026-12-19",redline:"major",rounds:4};
  assert.equal(summary(roster,[a],[],span).earned,0);
  const next=summary(roster,[a],[],periodOf(a.finished,"Week",6));
  assert.deepEqual([next.earned,next.assigned,next.severe,next.errors,next.timely,next.repeats],[20,0,1,1,0,1]);
  assert.equal(summary(roster,[{...job,redline:"scope"}],[],span).errors,0);
  assert.deepEqual([15,16,17,18,19].map(d=>timing({...job,finished:"2026-12-"+d},span.to)[1]),["good","good","watch","risk","risk"]);
  assert.deepEqual([1,2,3,4,5].map(rounds=>checks({...job,rounds})[1]),["good","info","watch","risk","risk"]);
});
test("dated schedules preserve history and support a zero-hour week, empty weeks and partial periods",()=>{
  const caps=[{person:"a",starts:span.from,hours:20,single_week:false},{person:"a",starts:"2026-12-19",hours:0,single_week:true}];
  const rows=loadByWeek(roster,[job],[],caps,{from:"2026-12-05",to:"2027-01-01"},6);
  assert.deepEqual(rows.map(r=>r.capacity),[80,60,40,60]);
  assert.equal(loadByWeek(roster,[],[],caps,{from:span.from,to:"2026-12-14"},6)[0].capacity,60*3/7);
  assert.equal(trend(roster,[job],[],span,6).length,7);
  assert.equal(trend(roster,[job],[],periodOf(span.from,"Year",6),6).length,12);
});

test("delivery, work quality, client feedback and named ratings are independent",()=>{
  const rated={...job,finished:"2026-12-18",rounds:1,redline:"scope",ratings:{coordination:"watch"}};
  assert.deepEqual(["delivery","quality","client","coordination","missing"].map(key=>api.indicatorValue(rated,key,span.to)[1]),
    ["risk","good","info","watch","quiet"]);
  assert.deepEqual(api.indicatorValue({...rated,rounds:2},"quality",span.to),["Round 2","info"]);
  assert.deepEqual(api.indicatorValue({...rated,status:"claimed",finished:null},"coordination",span.to),["Pending","quiet"]);
});
test("period shortcuts align to the configured working week and cross years and leap months",()=>{
  const pick=(today,label,first=6)=>api.hoursShortcuts(today,first).find(p=>p.label===label).anchor;
  assert.equal(pick("2027-01-01","Previous week"),"2026-12-19");
  assert.equal(pick("2027-01-01","2 weeks ago",1),"2026-12-14");
  assert.equal(pick("2027-01-01","Previous month"),"2026-12-01");
  assert.equal(pick("2024-03-31","Previous month"),"2024-02-01");
  assert.equal(pick("2024-03-31","12 months ago"),"2023-03-01");
});

test("editable indicator boundaries have no gaps and don't mutate approved work",()=>{
  const deadline={id:"delivery",name:"Deadline",active:true,categories:[
    {id:"ok",label:"Within deadline",color:"#40CAAD",until:0},{id:"late",label:"Late",color:"#FFAABB"}]};
  const original=structuredClone(job);
  assert.equal(api.validateMeasure(deadline,[]),"");
  for (const [days,id] of [[-1,"ok"],[0,"ok"],[1,"late"],[365,"late"]]) {
    const j={...job,finished:api.offset(job.due,days)};
    assert.equal(api.measureResult(j,deadline,span.to).id,id);
  }
  assert.equal(api.measureResult(job,deadline,span.to).color,"#40CAAD");
  assert.deepEqual(job,original);
  assert.ok(api.validateMeasure({...deadline,id:"quality"},[]));
  assert.ok(api.validateMeasure({...deadline,categories:[deadline.categories[0],deadline.categories[0]]},[]));
  assert.equal(api.swatch("#000000").color,"#ffffff");
  assert.equal(api.swatch("#ffffff").color,"#000000");
});
test("each feedback outcome can be regrouped and hidden indicators stay hidden",()=>{
  const [delivery,quality,client]=api.coreMeasures;
  const combined={...client,categories:[
    {id:"fine",label:"Clear",color:"#eeeeee",codes:["none","cleared","scope"]},
    {id:"error",label:"Fix",color:"#dd4411",codes:["minor","major","critical"]}]};
  assert.equal(api.validateMeasure(combined,[]),"");
  assert.equal(api.measureResult({...job,redline:"critical"},combined,span.to).label,"Fix");
  assert.equal(api.measureResult({...job,redline:"cleared"},combined,span.to).label,"Clear");
  assert.ok(api.validateMeasure({...combined,categories:[combined.categories[0]]},[]));
  assert.deepEqual(api.activeMeasures({coreIndicators:[delivery,{...quality,active:false},{...client,active:false}]}),[delivery]);
});
test("custom ratings follow IDs through relabeling, ordering and category retirement",()=>{
  const m={id:"drawing",name:"Drawing",active:true,categories:[{id:"v1",label:"New label",color:"#905DCB"}]};
  const rated={...job,ratings:{drawing:"v1"}};
  assert.equal(api.measureResult(rated,m,span.to).label,"New label");
  assert.equal(api.measureResult({...rated,status:"claimed"},m,span.to).label,"Pending");
  assert.equal(api.measureResult(job,m,span.to).label,"Unrated");
  assert.equal(api.measureResult(rated,{...m,retired:m.categories,categories:api.manualCategories},span.to).label,"New label (retired)");
  assert.ok(api.validateMeasure({...m,retired:m.categories},[]));
});
