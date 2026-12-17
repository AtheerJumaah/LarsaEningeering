import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
const raw=readFileSync(new URL('../public/engines/timeclock.html',import.meta.url),'utf8');
const pulse=readFileSync(new URL('../public/engines/larsa-pulse-board-v33.js',import.meta.url),'utf8');
const inner=JSON.parse(raw.split('\n').find(line=>line.startsWith('"<!DOCTYPE html>')));
function functions(names){
  const found=[];
  for(const block of inner.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)){
    const source=ts.createSourceFile('engine.js',block[1],ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
    function visit(node){if(ts.isFunctionDeclaration(node)&&names.includes(node.name?.text))found.push(node.getText(source));ts.forEachChild(node,visit);}
    visit(source);
  }return found.join('\n');
}
test('real embedded timesheet uses authoritative net hours, not gross shift duration',()=>{
  const logs=[['In','08:52:10.165'],['Break Start','08:53:13.388'],['Break End','08:57:32.769'],['Out','09:01:10.798']].map(([status,time])=>({uid:'e',type:'Office',status,time:`2026-10-12T${time}Z`}));
  const rows=[{uid:'e',Employee:'Test',Type:'Office',In:logs[0].time,Out:logs[3].time,Hours:281.252/3600,Open:false}];
  const window={parent:{__larsaAttendanceSessions:()=>rows}};
  const context=vm.createContext({state:{logs},window,Date,Map,Number,userName23:()=> 'Test'});
  vm.runInContext(functions(['larsaSharedAttendanceSessions','sessions23']),context);
  const actual=vm.runInContext('sessions23()',context);
  assert.equal(actual.length,1);assert.ok(Math.abs(actual[0].Hours-281.252/3600)<1e-10);
});

test('an embedded panel without its authoritative parent does not invent gross hours',()=>{
  const logs=[{uid:'e',status:'In',time:'2026-10-12T16:00:00Z'},{uid:'e',status:'Out',time:'2026-10-12T17:00:00Z'}];
  const context=vm.createContext({state:{logs},window:{parent:{}},Date,Map,Number,userName23:()=> 'Test'});
  vm.runInContext(functions(['larsaSharedAttendanceSessions','sessions23']),context);
  assert.equal(vm.runInContext('sessions23()',context).length,0);
});

test('real parent bridge respects current employee scope and sums daily net segments',()=>{
  const source=ts.createSourceFile('page.tsx',readFileSync(new URL('../app/page.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
  let effect;
  function visit(node){if(ts.isCallExpression(node)&&node.expression.getText(source)==='useEffect'&&node.arguments[0]?.getText(source).includes('holder.__larsaAttendanceSessions = readSessions'))effect=node.arguments[0].getText(source);ts.forEachChild(node,visit);}
  visit(source);assert.ok(effect);
  const users=[{id:'e',name:'Test'},{id:'other',name:'Other'},
    {id:'former',name:'Former',enabled:false,offboarded:true},
    {id:'pending',name:'Pending',enabled:true,pendingApproval:true}];
  const record={uid:'e',employee:'Test',mode:'Office',clockIn:'2026-10-12T04:00:00Z',clockOut:'2026-10-12T06:00:00Z',date:'2026-10-11',hours:0.5,presenceHours:1,breakHours:0.5,open:false};
  const window={};const sessionUserRef={current:{id:'e'}};
  const context=vm.createContext({window,sessionUserRef,Map,Set,Number,
    parseStore:()=>({users}),isAdmin:actor=>actor.access==='Super Admin',scopedUsers:actor=>users.filter(user=>user.id===actor.id),
    buildClockSessions:()=>[record,{...record,date:'2026-10-12',hours:0.75,breakHours:0.25},{...record,uid:'other',hours:8},
      {...record,uid:'former',employee:'Former',hours:0},
      {...record,uid:'pending',employee:'Pending',hours:0},
      {...record,uid:'missing',employee:'Former staff (missing)',hours:0}]});
  vm.runInContext(ts.transpileModule(`(${effect})();`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,context);
  const rows=window.__larsaAttendanceSessions();assert.equal(rows.length,1);
  assert.equal(rows[0].uid,'e');assert.equal(rows[0].Hours,1.25);assert.equal(rows[0].BreakHours,0.75);
  assert.equal(JSON.stringify(rows[0].Days),JSON.stringify([{Date:'2026-10-11',Hours:0.5},{Date:'2026-10-12',Hours:0.75}]));
  sessionUserRef.current=null;assert.equal(window.__larsaAttendanceSessions().length,0);
  sessionUserRef.current={id:'e'};users[0].enabled=false;assert.equal(window.__larsaAttendanceSessions().length,0);
  users[0].enabled=true;users[0].access='Super Admin';
  assert.deepEqual(Array.from(window.__larsaAttendanceSessions(),row=>row.uid),['e','other']);
});

test('timesheet presentation reuses timezone formatters and does not add an artificial first-pass wait',()=>{
  assert.match(pulse,/DATE_PARTS_FORMATTER=new Intl\.DateTimeFormat/);
  assert.match(pulse,/TIME_FORMATTER=new Intl\.DateTimeFormat/);
  assert.match(pulse,/function periodRows\(st\)[\s\S]*?periodCache\.source===source/);
  assert.ok(pulse.includes("if(TZ===next&&TIME_FORMATTER)return false;"));
  assert.ok(pulse.includes("setZone:switchZone"));
  assert.doesNotMatch(pulse,/__v33DataWarm/);
});

test('embedded timesheet totals only the overnight hours in the selected calendar range',()=>{
  const source=ts.createSourceFile('pulse.js',pulse,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
  const wanted=[];
  function visit(node){if(ts.isFunctionDeclaration(node)&&['iso','sessionDay','periodRows','byDay','num'].includes(node.name?.text))wanted.push(node.getText(source));ts.forEachChild(node,visit)}
  visit(source);
  const sessions=[{Type:'Site',Employee:'Test',In:'2026-10-12T04:00:00Z',Out:'2026-10-12T06:00:00Z',Hours:1.25,Days:[{Date:'2026-10-11',Hours:0.5},{Date:'2026-10-12',Hours:0.75}]}];
  const context=vm.createContext({W:{},Date,Number,bounds:st=>({a:st.from,b:st.to}),mode:s=>s.Type,sourceSessions:()=>sessions});
  vm.runInContext('var periodCache=null;\n'+wanted.join('\n'),context);
  const secondDay=context.periodRows({from:'2026-10-12',to:'2026-10-12'});
  assert.equal(secondDay.length,1);
  assert.equal(secondDay[0].Hours,0.75);
  assert.equal(secondDay[0].In,sessions[0].In);
  assert.equal(context.byDay(secondDay)['2026-10-12'].Site,0.75);
  assert.equal(context.periodRows({from:'2026-10-11',to:'2026-10-12'}).reduce((sum,row)=>sum+row.Hours,0),1.25);
  assert.equal(sessions[0].Hours,1.25);
});

test('bar chart uses a dedicated fast render instead of building and hiding the calendar',()=>{
  assert.match(pulse,/function drawBarSheet\(c,st\)/);
  assert.match(pulse,/if\(c&&st\.view==='bars'\)\{drawBarSheet\(c,st\);return\}/);
  assert.doesNotMatch(pulse,/querySelectorAll\('\.v33-insights,\.v33-board'\)/);
});

test('embedded timesheet uses the platform week boundary for week and month bands',()=>{
  const source=ts.createSourceFile('pulse.js',pulse,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
  const wanted=new Map();
  function visit(node){if(ts.isFunctionDeclaration(node)&&['reportingWeekStartDay','shiftKey','startOfWeek','bounds'].includes(node.name?.text))wanted.set(node.name.text,node.getText(source));ts.forEachChild(node,visit)}
  visit(source);
  assert.equal(wanted.size,4);
  let saved=null;
  const context=vm.createContext({W:{localStorage:{getItem:()=>saved}},Date,Number});
  vm.runInContext([...wanted.values()].join('\n')+'\nfunction today(){return "2026-11-11"}',context);
  assert.equal(vm.runInContext('bounds({period:"week"}).a',context),'2026-11-07');
  saved='1';
  assert.equal(vm.runInContext('bounds({period:"week"}).a',context),'2026-11-09');
  assert.equal(vm.runInContext('startOfWeek("2026-11-01")',context),'2026-10-26');
  saved='bad';
  assert.equal(vm.runInContext('bounds({period:"week"}).a',context),'2026-11-07');
});

test('team details survive a new snapshot and disappear immediately when access changes',()=>{
  const source=ts.createSourceFile('pulse.js',pulse,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
  const functions=[];
  function collect(n){
    if(ts.isFunctionDeclaration(n)&&['sameTeamRow','refreshTeamDetail'].includes(n.name?.text)) functions.push(n);
    ts.forEachChild(n,collect);
  }
  collect(source);
  const context=vm.createContext({});
  vm.runInContext(functions.map(n=>n.getText(source)).join('\n'),context);
  const row={uid:'one',In:'2026-12-16T12:00Z',Date:'2026-12-16',Employee:'Test',Hours:3};
  let removed=false;
  const drawer={teamSelection:[row],remove(){removed=true}};
  context.refreshTeamDetail(drawer,[{...row},{...row,uid:'two'}],false);
  assert.equal(removed,false);
  context.refreshTeamDetail(drawer,[{...row,uid:'two'}],false);
  assert.equal(removed,true);
  removed=false;
  context.refreshTeamDetail(drawer,[{...row}],true);
  assert.equal(removed,true);
});
