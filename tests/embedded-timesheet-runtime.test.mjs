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
  assert.equal(JSON.stringify(rows[0].Days),JSON.stringify([{Date:'2026-10-11',Hours:0.5,PresenceHours:1,BreakHours:0.5},{Date:'2026-10-12',Hours:0.75,PresenceHours:1,BreakHours:0.25}]));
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

function reportLogic(names,globals){
  const source=ts.createSourceFile('pulse.js',pulse,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
  const wanted=new Map();
  function visit(node){
    if(ts.isFunctionDeclaration(node)&&names.includes(node.name?.text))wanted.set(node.name.text,node.getText(source));
    ts.forEachChild(node,visit);
  }
  visit(source);
  assert.equal(wanted.size,names.length);
  const context=vm.createContext(globals);
  vm.runInContext([...wanted.values()].join('\n'),context);
  return context;
}

test('timesheet periods always run Saturday through Friday with full calendar months',()=>{
  let date='2026-12-17';
  const ctx=reportLogic(['shiftKey','startOfWeek','bounds','rangeDays'],{
    W:{localStorage:{getItem:()=>'1'}},today:()=>date,
  });
  const dates=(period,offset=0)=>({...ctx.bounds({period,offset})});
  for(const [i,start] of ['2026-12-12','2026-12-05','2026-11-28','2026-11-21','2026-11-14'].entries()){
    assert.deepEqual(dates('week',i),{a:start,b:ctx.shiftKey(start,6)});
  }
  assert.deepEqual(dates('fourWeeks'),{a:'2026-11-14',b:'2026-12-11'});
  assert.deepEqual(dates('month',3),{a:'2026-09-01',b:'2026-09-30'});
  date='2027-01-01';
  assert.deepEqual(dates('week'),{a:'2026-12-26',b:'2027-01-01'});
  assert.deepEqual(dates('month',1),{a:'2026-12-01',b:'2026-12-31'});
  date='2027-01-02';
  assert.deepEqual(dates('week'),{a:'2027-01-02',b:'2027-01-08'});
  date='2024-03-31';
  assert.deepEqual(dates('month',1),{a:'2024-02-01',b:'2024-02-29'});
  assert.equal(ctx.startOfWeek('2024-03-10'),'2024-03-09');
  assert.equal(ctx.rangeDays('2026-10-31','2026-11-06').length,7);
  assert.deepEqual({...ctx.bounds({period:'custom',from:'2026-11-04',to:'2026-10-30'})},{a:'2026-10-30',b:'2026-11-04'});
});

test('daily details match the selected total, employee, mode and clipped week',()=>{
  const W={};
  const ctx=reportLogic(['breakdown','summarize','name','mode','status','num','byDay','sessionDay','shiftKey','rangeDays','duration','esc'],{
    W,dayLabel:k=>k,dateRange:b=>b.a+' to '+b.b,zoneName:()=>'Baghdad',
  });
  const rows=[
    {Employee:'A',Type:'Office',Date:'2026-12-01',Hours:0.75,BreakHours:0.25,Out:'closed'},
    {Employee:'A',Type:'Online',Date:'2026-12-02',Hours:1.25,BreakHours:0.25,Out:'closed'},
    {Employee:'B',Type:'Site',Date:'2026-12-02',Hours:2,Review:true},
  ];
  const inspect=focus=>ctx.breakdown({focus},{a:'2026-12-01',b:'2026-12-03'},rows,['A','B']);
  assert.match(inspect({metric:'all'}),/Total hours · 4h 00m/);
  assert.match(inspect({person:'A'}),/A · 2h 00m/);
  assert.equal(W.__v33Days['2026-12-02'].length,1);
  assert.match(inspect({metric:'Office'}),/0h 15m on break/);
  assert.match(inspect({metric:'attention'}),/Needs attention · 2h 00m/);
  assert.match(inspect({metric:'all',a:'2026-12-02',b:'2026-12-03'}),/Total hours · 3h 15m/);
  assert.deepEqual(Object.keys(W.__v33Days),['2026-12-02','2026-12-03']);
  assert.equal(inspect({person:'Out of scope'}),'');
  assert.equal(Object.keys(W.__v33Days).length,0);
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
