"use client";

import { makeHoursDemo } from "../lib/performanceHoursDemo";
import { practiceBoard, type Practice } from "../lib/hoursPractice";
import { useState, useMemo, type ReactNode } from "react";
import { ArrowDownUp, Download, Printer } from "lucide-react";
import { activeMeasures, categoriesOf, measureResult, type Category, type Indicator, days, fault, inside, loadByWeek, offset, periodOf, summary,
  type Job, type Person, type Session, type Snapshot, type Span } from "../lib/performanceHours";

type Score=ReturnType<typeof summary>;
type Row=Score&{p:Person};
const hours=(x:number)=>Number(x.toFixed(2)).toLocaleString("en-US")+" h";
const ratio=(a:number,b:number)=>b?Number((100*a/b).toFixed(1))+"%":"—";
const stamp=(d:string)=>new Date(d+"T12:00:00Z").toLocaleDateString("en-US",{month:"short",day:"numeric",timeZone:"UTC"});
export function matchesBand(j:Job,key:string,measures:Indicator[]){
  const [id,category]=key.split(":");
  const measure=measures.find(m=>m.id===id);
  return j.status==="approved"&&!!measure&&measureResult(j,measure,j.due).id===category;
}
export function bandLabel(key:string,measures:Indicator[]){
  const [id,category]=key.split(":");
  const m=measures.find(i=>i.id===id);
  if(!m)return "Category";
  const c=categoriesOf(m).find(x=>x.id===category);
  const old=m.retired?.find(x=>x.id===category);
  return m.name+" · "+(c?.label??(old?old.label+" (retired)":"Unrated"));
}
function distribution(jobs:Job[],m:Indicator){
  const bins=new Map<string,Category & {count:number}>();
  for(const c of categoriesOf(m))bins.set(c.id,{...c,count:0});
  for(const job of jobs){
    const c=measureResult(job,m,job.due);
    const bin=bins.get(c.id);
    if(bin)bin.count++;else bins.set(c.id,{...c,count:1});
  }
  return [...bins.values()];
}
function Mark({value}:{value:string[]}){return <span className={"hp-badge hp-"+value[1]}>{value[0]}</span>}
export function QualityBands({jobs,measures,open}:{jobs:Job[];measures:Indicator[];open:(filter:string)=>void}){
  return <section className="hp-card hw-quality"><header><h3>Results by indicator</h3><small>{jobs.length} approved milestones</small></header>
    <div className="hw-bands">{measures.map(m=>{
      const {id,name}=m;
      const counts=distribution(jobs,m);
      return <div key={id}><header><b>{name}</b><small>{id==="delivery"?ratio(jobs.filter(j=>j.finished&&j.finished<=j.due).length,jobs.length)+" on schedule":
        id==="quality"?ratio(jobs.filter(j=>j.rounds===1).length,jobs.length)+" first pass":id==="client"?jobs.filter(fault).length+" errors":
        jobs.filter(j=>j.ratings?.[id]).length+" of "+jobs.length+" rated"}</small></header>
        <div className="hw-band">{counts.filter(c=>c.count).map(c=><button key={c.id}
          aria-label={name+" · "+c.label+" · "+c.count} title={c.label+" · "+c.count}
          style={{flex:c.count,backgroundColor:c.color}} onClick={()=>open(id+":"+c.id)}/>)}</div>
        <div className="hw-legend">{counts.map(c=><button key={c.id} disabled={!c.count} onClick={()=>open(id+":"+c.id)}>
          <i style={{backgroundColor:c.color}}/>{c.label}<b>{c.count}</b></button>)}</div>
      </div>
    })}</div>
  </section>
}

export function TeamProgress({rows,jobs,span,inspect,projects,edit}:{
  rows:Row[];jobs:Job[];span:Span;inspect:(person:string)=>void;projects:(person:string)=>void;edit?:(p:string)=>void;
}){
  const [order,sort]=useState("Performance");
  const [up,direction]=useState(false);
  const [query,search]=useState("");
  const keys:Record<string,(r:Row)=>number>={
    Target:r=>r.paid,Assigned:r=>r.assigned,Available:r=>r.delta,Clocked:r=>r.presence,Effective:r=>r.net,
    Pending:r=>r.pending,Approved:r=>r.earned,Performance:r=>r.paid?r.earned/r.paid:-1,
    "On time":r=>r.done?r.timely/r.done:-1,"First pass":r=>r.done?r.first_pass/r.done:-1,Errors:r=>r.errors
  };
  const visible=rows.filter(r=>r.p.name.toLowerCase().includes(query.toLowerCase())).sort((a,b)=>
    (up?1:-1)*(order==="Employee"?a.p.name.localeCompare(b.p.name):keys[order](a)-keys[order](b)));
  function th(k:string){return <th key={k} aria-sort={k===order?up?"ascending":"descending":"none"}><button onClick={()=>{sort(k);direction(k===order?!up:k==="Employee")}}>{k}<ArrowDownUp size={11}/></button></th>}
  return <section className="hp-card hw-ranks"><header><h3>Employee scorecards</h3><div className="hp-tools">
    <input type="search" aria-label="Find employee" placeholder="Find employee" value={query} onChange={e=>search(e.target.value)}/>
  </div></header>
    <div className="hp-table"><table><thead><tr>{th("Employee")}{th("Performance")}<th>Work</th>
      {["Target","Assigned","Available","Clocked","Effective","Pending","Approved","On time","First pass","Errors"].map(th)}{edit&&<th>Schedule</th>}</tr></thead>
      <tbody>{visible.map(r=>{
        return <tr key={r.p.id}><td><button className="hw-name" onClick={()=>inspect(r.p.id)}>{r.p.name}</button><small>{r.p.department}</small></td>
          <td><b>{ratio(r.earned,r.paid)}</b><small>{hours(r.earned)} / {hours(r.paid)}</small></td>
          <td><button onClick={()=>projects(r.p.id)}>Jobs</button></td><td>{hours(r.paid)}{(r.p.leaveHours||0)>0&&<small>−{hours(r.p.leaveHours!)} leave</small>}</td><td>{hours(r.assigned)}</td>
          <td><Mark value={r.delta<0?[hours(-r.delta)+" over","risk"]:r.delta===0?["Full","good"]:[hours(r.delta),"quiet"]}/></td>
          <td>{hours(r.presence)}</td><td>{hours(r.net)}</td><td>{hours(r.pending)}</td><td>{hours(r.earned)}</td>
          <td>{ratio(r.timely,r.done)}</td><td>{ratio(r.first_pass,r.done)}</td><td>{r.errors?<Mark value={[String(r.errors),r.severe?"risk":"watch"]}/>:0}</td>
          {edit&&<td><button onClick={()=>edit(r.p.id)}>Schedule</button></td>}</tr>
      })}</tbody></table></div>
  </section>
}

export function saveSheet(title:string,rows:(number|string)[][],sample:boolean){
  const content=rows.map(row=>row.map(x=>'"'+(typeof x==="number"?String(Number(x.toFixed(3))):x.replace(/^(\s*[=+@-])/,"'$1")).replaceAll('"','""')+'"').join(",")).join("\r\n");
  const url=URL.createObjectURL(new Blob(["\uFEFF"+(sample?'"Fictional data"\r\n':"")+content],{type:"text/csv;charset=utf-8"}));
  const a=document.createElement("a");a.href=url;a.download=(sample?"Sample-":"")+title+".csv";a.click();setTimeout(()=>URL.revokeObjectURL(url),1200);
}

export function Reports({data,people,sessions,span,sample,selectPeriod,children}:{
  data:Snapshot;people:Person[];sessions:Session[];span:Span;sample:boolean;selectPeriod:(s:Span)=>void;children:ReactNode;
}){
  const [by,change]=useState<"Week"|"Month"|"Employee"|"Team"|"Department"|"Project">("Employee");
  const names=new Set(people.map(p=>p.id));
  const jobs=data.jobs.filter(j=>names.has(j.person)&&j.status!=="cancelled");
  const total=summary(people,jobs,sessions,span);
  const measures=activeMeasures(data);
  const approved=jobs.filter(j=>j.status==="approved"&&inside(j.finished,span));
  const rows:{name:string;score:Score;period?:Span;work:Job[]}[]=[];
  if(by==="Week"||by==="Month"){
    for(let from=span.from;from<=span.to;){
      const end=periodOf(from,by,data.firstDay).to;
      const to=end<span.to?end:span.to;
      const s=summary(people,jobs,sessions,{from,to});
      s.paid=loadByWeek(people,[],[],data.capacity,{from,to},data.firstDay).reduce((n,w)=>n+w.capacity,0);
      rows.push({name:stamp(from)+" – "+stamp(to),score:s,period:{from,to},work:approved.filter(j=>inside(j.finished,{from,to}))});
      from=offset(to,1);
    }
  }else if(by==="Project"){
    for(const job of new Set(jobs.map(j=>j.job)))rows.push({name:job,work:approved.filter(j=>j.job===job),score:summary(people,jobs.filter(j=>j.job===job),[],span)});
  }else if(by==="Employee"){
    for(const person of people)rows.push({name:person.name,work:approved.filter(j=>j.person===person.id),score:summary([person],jobs,sessions,span)});
  }else{
    for(const g of data.groups.filter(g=>g.code.startsWith(by==="Team"?"team:":"dept:"))){
      const members=people.filter(p=>g.ids?.includes(p.id));
      if(members.length)rows.push({name:g.label+(members.length<g.people?" (partial)":""),work:approved.filter(j=>members.some(p=>p.id===j.person)),score:summary(members,jobs,sessions,span)});
    }
  }
  const project=by==="Project";
  const columns=[by,"Assigned","Reported","Pending","Approved",...project?[]:["Target","Clocked","Effective","Performance"],"On time","First pass","Checks / job","Client errors",...measures.map(m=>m.name)];
  const breakdown=rows.map(r=>measures.map(m=>distribution(r.work,m).filter(c=>c.count)));
  const table=rows.map(({name,score:s},i)=>[name,s.assigned,s.spent,s.pending,s.earned,...project?[]:[s.paid,s.presence,s.net,ratio(s.earned,s.paid)],
    ratio(s.timely,s.done),ratio(s.first_pass,s.done),s.done?Number((s.rounds/s.done).toFixed(2)):"—",s.errors,
    ...breakdown[i].map(list=>list.map(c=>c.label+" × "+c.count).join(" / ")||"—")]);
  const months=(+span.to.slice(0,4)-+span.from.slice(0,4))*12+(+span.to.slice(5,7)-+span.from.slice(5,7))+1;
  return <>
    <section className="hp-card"><header><div><small>{sample?"Private sample":"Larsa Control"} · {span.from} – {span.to}</small><h3>Hours reports</h3></div>
      <div className="hp-tools hw-noprint"><button onClick={()=>saveSheet("Hours-by-"+by+"-"+span.from+"-"+span.to,[columns,...table],sample)}><Download size={14}/>Export report</button>
        <button onClick={()=>window.print()}><Printer size={14}/>Print</button></div></header>
      <div className="hw-tally"><span>Approved in period<b>{hours(total.earned)}</b></span><span>Weekly average<b>{hours(total.weekly)}</b></span>
      <span>Per calendar month<b>{hours(total.earned/months)}</b></span><span>Weekly per person<b>{hours(total.weekly/Math.max(1,people.length))}</b></span></div>
      <div className="hp-switch hw-noprint">{(["Employee","Team","Department","Project","Week","Month"] as const).map(x=><button key={x} aria-pressed={x===by} onClick={()=>change(x)}>{x}</button>)}</div>
      <div className="hp-table"><table><thead><tr>{columns.map((c,i)=><th key={i}>{c}</th>)}</tr></thead><tbody>
        {table.map((r,i)=><tr key={i}>{r.map((val,k)=><td key={k}>{!k&&rows[i].period?<button onClick={()=>selectPeriod(rows[i].period!)}>{val}</button>:
          k>=columns.length-measures.length&&val!=="—"?<div className="hi-key">{breakdown[i][k-columns.length+measures.length].map(c=><span key={c.id}><i style={{backgroundColor:c.color}}/>{c.label} × {c.count}</span>)}</div>:typeof val==="number"?Number(val.toFixed(2)):val}</td>)}</tr>)}
      </tbody></table></div>
      {!table.length&&<p>No matching records for this breakdown.</p>}
      <small>Indicator counts use approved milestones. Reported time comes from employee entries. Monthly averages include partial calendar months. Team membership can overlap.</small>
    </section>
    {children}
  </>;
}

export function AnnualReport({data,people,practice,today}:{data:Snapshot;people:Person[];practice?:Practice;today:string}){
  const year=Number(today.slice(0,4));
  const rows=useMemo(()=>[year,year-1,year-2,year-3].map(yr=>{
    const span={from:yr+"-01-01",to:yr===year?today:yr+"-12-31"};
    const paid=loadByWeek(people,[],[],data.capacity,span,data.firstDay).reduce((sum,w)=>sum+w.capacity,0);
    const totals={yr,paid,done:0,earned:0,timely:0,first_pass:0,errors:0,weeks:(days(span.from,span.to)+1)/7};
    if(practice){
      const demo=makeHoursDemo(today,data.firstDay,span);
      const jobs=practiceBoard(demo.snapshot,practice,span,demo.viewer.id,false).jobs;
      const {earned,done,timely,first_pass,errors}=summary(people,jobs,[],span);
      return {...totals,earned,done,timely,first_pass,errors};
    }
    for(const a of data.annual??[]){
      if(a.yr!==yr||!people.some(p=>p.id===a.person))continue;
      for(const key of ["earned","done","timely","first_pass","errors"] as const)totals[key]+=a[key];
    }
    return totals;
  }),[data,people,practice,today,year]);
  const prior=rows.slice(1).filter(r=>r.done);
  const fields=["Year","Target","Approved","Per week","Performance","On time","First pass","Client errors"];
  const table=rows.map(r=>[String(r.yr)+(r.yr===year?" YTD":""),hours(r.paid),...r.done?
    [hours(r.earned),hours(r.earned/r.weeks),ratio(r.earned,r.paid),ratio(r.timely,r.done),ratio(r.first_pass,r.done),String(r.errors)]:
    ["No approvals","—","—","—","—","—"]]);
  return <section className="hp-card">
    <header><div><small>Current selection · through {today}</small><h3>Yearly performance</h3></div>
      <button className="hw-noprint" onClick={()=>saveSheet("Yearly-performance-"+today,[fields,...table],!!practice)}><Download size={14}/>Export years</button></header>
    <div className="hw-metric"><b>{prior.length?hours(prior.reduce((n,r)=>n+r.earned,0)/prior.length):"—"} annual average</b>
      <span>{prior.length} of 3 prior calendar years with approved work</span></div>
    <div className="hp-table"><table><thead><tr>{fields.map(x=><th key={x}>{x}</th>)}</tr></thead>
      <tbody>{table.map(row=><tr key={row[0]}>{row.map((x,i)=><td key={i}>{x}</td>)}</tr>)}</tbody></table></div>
    <small>Years without approvals and the year in progress are excluded from the average. Capacity uses the current roster and dated schedules. Partial records can understate a year’s output.</small>
  </section>;
}
