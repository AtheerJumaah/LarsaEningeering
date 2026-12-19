"use client";

import { makeHoursDemo } from "../lib/performanceHoursDemo";
import { practiceBoard, type Practice } from "../lib/hoursPractice";
import { useState, useMemo, type ReactNode } from "react";
import { ArrowDownUp, Download, Printer } from "lucide-react";
import { checks, days, fault, inside, loadByWeek, offset, periodOf, summary, timing,
  type Job, type Person, type Session, type Snapshot, type Span } from "../lib/performanceHours";

type Score=ReturnType<typeof summary>;
type Row=Score&{p:Person};
const hours=(x:number)=>Number(x.toFixed(2)).toLocaleString("en-US")+" h";
const ratio=(a:number,b:number)=>b?Number((100*a/b).toFixed(1))+"%":"—";
const stamp=(d:string)=>new Date(d+"T12:00:00Z").toLocaleDateString("en-US",{month:"short",day:"numeric",timeZone:"UTC"});
const legend={
  delivery:[["Early","excellent"],["On time","good"],["1d late","watch"],["2d late","risk"],["3d+ late","severe"]],
  quality:[["First pass","excellent"],["Round 2","good"],["Round 3","watch"],["Round 4","risk"],["5+ rounds","severe"]],
  client:[["No error","good"],["Scope change","info"],["Minor","watch"],["Major","risk"],["Critical","severe"]],
};
type Lens=keyof typeof legend;
export const clientRating=(j:Job)=>j.redline==="scope"?["Scope change","info"]:j.redline==="minor"?["Minor","watch"]:
  j.redline==="major"?["Major","risk"]:j.redline==="critical"?["Critical","severe"]:j.redline==="cleared"?["Cleared","good"]:
  j.status==="approved"?["No error","good"]:["—","quiet"];
const evaluate=(j:Job,lens:Lens)=>lens==="delivery"?timing(j,j.due):lens==="quality"?checks(j):clientRating(j);
export function Mark({value}:{value:string[]}){return <span className={"hp-badge hp-"+value[1]}>{value[0]}</span>}
function band(j:Job,lens:Lens){return legend[lens].find(([,tone])=>tone===evaluate(j,lens)[1])??["Open","quiet"]}
export function matchesBand(j:Job,key:string){
  return (Object.keys(legend) as Lens[]).some(l=>key===l+":"+band(j,l)[0]);
}
const details=(lens:Lens)=>lens==="delivery"?"Delivery":lens==="quality"?"Engineering checks":"Client feedback";
export function QualityBands({jobs,open}:{jobs:Job[];open:(filter:string)=>void}){
  return <section className="hp-card hw-quality"><header><h3>Delivery & engineering quality</h3><small>{jobs.length} approved milestones</small></header>
    <div className="hw-bands">{(Object.keys(legend) as Lens[]).map(lens=>{
      const counts=legend[lens].map(([label,tone])=>({label,tone,count:jobs.filter(j=>band(j,lens)[1]===tone).length}));
      return <div key={lens}><header><b>{details(lens)}</b><small>{lens==="delivery"?ratio(counts[0].count+counts[1].count,jobs.length)+" on schedule":
        lens==="quality"?ratio(counts[0].count,jobs.length)+" first pass":jobs.filter(fault).length+" errors"}</small></header>
        <div className="hw-band">{counts.filter(c=>c.count).map(c=><button key={c.label} className={"hw-"+c.tone}
          aria-label={c.label+" · "+c.count+" jobs"} title={c.label+" · "+c.count} style={{flex:c.count}} onClick={()=>open(lens+":"+c.label)}/>)}</div>
        <div className="hw-legend">{counts.map(c=><button key={c.label} disabled={!c.count} onClick={()=>open(lens+":"+c.label)}>
          <i className={"hw-"+c.tone}/>{c.label}<b>{c.count}</b></button>)}</div>
      </div>
    })}</div>
  </section>
}

export function TeamProgress({rows,jobs,span,inspect,projects,edit}:{
  rows:Row[];jobs:Job[];span:Span;inspect:(person:string)=>void;projects:(person:string)=>void;edit?:(p:string)=>void;
}){
  const [order,sort]=useState("Performance");
  const [up,direction]=useState(false);
  const [lens,set]=useState<Lens>("delivery");
  const [query,search]=useState("");
  const keys:Record<string,(r:Row)=>number>={
    Scheduled:r=>r.paid,Assigned:r=>r.assigned,Available:r=>r.delta,Clocked:r=>r.presence,Effective:r=>r.net,
    Pending:r=>r.pending,Approved:r=>r.earned,Performance:r=>r.paid?r.earned/r.paid:-1,
    "On time":r=>r.done?r.timely/r.done:-1,"First pass":r=>r.done?r.first_pass/r.done:-1,Errors:r=>r.errors
  };
  const visible=rows.filter(r=>r.p.name.toLowerCase().includes(query.toLowerCase())).sort((a,b)=>
    (up?1:-1)*(order==="Employee"?a.p.name.localeCompare(b.p.name):keys[order](a)-keys[order](b)));
  function th(k:string){return <th key={k} aria-sort={k===order?up?"ascending":"descending":"none"}><button onClick={()=>{sort(k);direction(k===order?!up:k==="Employee")}}>{k}<ArrowDownUp size={11}/></button></th>}
  return <section className="hp-card hw-ranks"><header><h3>Employee scorecards</h3><div className="hp-tools">
    <input type="search" aria-label="Find employee" placeholder="Find employee" value={query} onChange={e=>search(e.target.value)}/>
    <div className="hp-switch">{(Object.keys(legend) as Lens[]).map(k=><button key={k} aria-pressed={k===lens} onClick={()=>set(k)}>{details(k)}</button>)}</div>
  </div></header>
    <div className="hp-table"><table><thead><tr>{th("Employee")}{th("Performance")}<th>Approved work · {details(lens)}</th>
      {["Scheduled","Assigned","Available","Clocked","Effective","Pending","Approved","On time","First pass","Errors"].map(th)}{edit&&<th>Target</th>}</tr></thead>
      <tbody>{visible.map(r=>{
        const completed=jobs.filter(j=>j.person===r.p.id&&j.status==="approved"&&inside(j.finished,span));
        return <tr key={r.p.id}><td><button className="hw-name" onClick={()=>inspect(r.p.id)}>{r.p.name}</button><small>{r.p.department}</small></td>
          <td><b>{ratio(r.earned,r.paid)}</b><small>{hours(r.earned)} / {hours(r.paid)}</small></td>
          <td><button aria-label={"Work for "+r.p.name} className="hw-strip" onClick={()=>projects(r.p.id)}>
            {completed.map(j=><i key={j.id} className={"hw-"+evaluate(j,lens)[1]} style={{flex:j.credit||0.25}}
              title={j.job+" · "+hours(j.credit||0)+" · "+evaluate(j,lens)[0]}/>)}
            {r.paid>r.earned&&<i className="hw-empty" style={{flex:r.paid-r.earned}}/>}
          </button></td><td>{hours(r.paid)}</td><td>{hours(r.assigned)}</td>
          <td><Mark value={r.delta<0?[hours(-r.delta)+" over","risk"]:r.delta===0?["Full","good"]:[hours(r.delta),"quiet"]}/></td>
          <td>{hours(r.presence)}</td><td>{hours(r.net)}</td><td>{hours(r.pending)}</td><td>{hours(r.earned)}</td>
          <td>{ratio(r.timely,r.done)}</td><td>{ratio(r.first_pass,r.done)}</td><td>{r.errors?<Mark value={[String(r.errors),r.severe?"severe":"risk"]}/>:0}</td>
          {edit&&<td><button onClick={()=>edit(r.p.id)}>Schedule</button></td>}</tr>
      })}</tbody></table></div>
      <div className="hw-legend">{legend[lens].map(([label,tone])=><span key={tone}><i className={"hw-"+tone}/>{label}</span>)}<span><i className="hw-empty"/>To target</span></div>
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
  const rows:{name:string;score:Score;period?:Span}[]=[];
  if(by==="Week"||by==="Month"){
    for(let from=span.from;from<=span.to;){
      const end=periodOf(from,by,data.firstDay).to;
      const to=end<span.to?end:span.to;
      const s=summary(people,jobs,sessions,{from,to});
      s.paid=loadByWeek(people,[],[],data.capacity,{from,to},data.firstDay).reduce((n,w)=>n+w.capacity,0);
      rows.push({name:stamp(from)+" – "+stamp(to),score:s,period:{from,to}});
      from=offset(to,1);
    }
  }else if(by==="Project"){
    for(const job of new Set(jobs.map(j=>j.job)))rows.push({name:job,score:summary(people,jobs.filter(j=>j.job===job),[],span)});
  }else if(by==="Employee"){
    for(const person of people)rows.push({name:person.name,score:summary([person],jobs,sessions,span)});
  }else{
    for(const g of data.groups.filter(g=>g.code.startsWith(by==="Team"?"team:":"dept:"))){
      const members=people.filter(p=>g.ids?.includes(p.id));
      if(members.length)rows.push({name:g.label+(members.length<g.people?" (partial)":""),score:summary(members,jobs,sessions,span)});
    }
  }
  const project=by==="Project";
  const columns=[by,"Assigned","Reported","Pending","Approved",...project?[]:["Scheduled","Clocked","Effective","Performance"],"On time","First pass","Checks / job","Client errors","Clean hours"];
  const table=rows.map(({name,score:s})=>[name,s.assigned,s.spent,s.pending,s.earned,...project?[]:[s.paid,s.presence,s.net,ratio(s.earned,s.paid)],
    ratio(s.timely,s.done),ratio(s.first_pass,s.done),s.done?Number((s.rounds/s.done).toFixed(2)):"—",s.errors,s.clean]);
  const months=(+span.to.slice(0,4)-+span.from.slice(0,4))*12+(+span.to.slice(5,7)-+span.from.slice(5,7))+1;
  return <>
    <section className="hp-card"><header><div><small>{sample?"Private sample":"Larsa Control"} · {span.from} – {span.to}</small><h3>Hours reports</h3></div>
      <div className="hp-tools hw-noprint"><button onClick={()=>saveSheet("Hours-by-"+by+"-"+span.from+"-"+span.to,[columns,...table],sample)}><Download size={14}/>Export report</button>
        <button onClick={()=>window.print()}><Printer size={14}/>Print</button></div></header>
      <div className="hw-tally"><span>Approved in period<b>{hours(total.earned)}</b></span><span>Weekly average<b>{hours(total.weekly)}</b></span>
      <span>Per calendar month<b>{hours(total.earned/months)}</b></span><span>Weekly per person<b>{hours(total.weekly/Math.max(1,people.length))}</b></span></div>
      <div className="hp-switch hw-noprint">{(["Employee","Team","Department","Project","Week","Month"] as const).map(x=><button key={x} aria-pressed={x===by} onClick={()=>change(x)}>{x}</button>)}</div>
      <div className="hp-table"><table><thead><tr>{columns.map(c=><th key={c}>{c}</th>)}</tr></thead><tbody>
        {table.map((r,i)=><tr key={i}>{r.map((val,k)=><td key={k}>{!k&&rows[i].period?<button onClick={()=>selectPeriod(rows[i].period!)}>{val}</button>:
          typeof val==="number"?Number(val.toFixed(2)):val}</td>)}</tr>)}
      </tbody></table></div>
      {!table.length&&<p>No matching records for this breakdown.</p>}
      <small>Reported time comes from employee entries. Clean hours passed within two rounds, on schedule, with no recorded client error. Monthly averages include partial calendar months. Team membership can overlap.</small>
    </section>
    {children}
  </>;
}

export function AnnualReport({data,people,practice,today}:{data:Snapshot;people:Person[];practice?:Practice;today:string}){
  const year=Number(today.slice(0,4));
  const rows=useMemo(()=>[year,year-1,year-2,year-3].map(yr=>{
    const span={from:yr+"-01-01",to:yr===year?today:yr+"-12-31"};
    const paid=loadByWeek(people,[],[],data.capacity,span,data.firstDay).reduce((sum,w)=>sum+w.capacity,0);
    const totals={yr,paid,done:0,earned:0,clean:0,timely:0,first_pass:0,errors:0,weeks:(days(span.from,span.to)+1)/7};
    if(practice){
      const demo=makeHoursDemo(today,data.firstDay,span);
      const jobs=practiceBoard(demo.snapshot,practice,span,demo.viewer.id,false).jobs;
      const {earned,clean,done,timely,first_pass,errors}=summary(people,jobs,[],span);
      return {...totals,earned,clean,done,timely,first_pass,errors};
    }
    for(const a of data.annual??[]){
      if(a.yr!==yr||!people.some(p=>p.id===a.person))continue;
      for(const key of ["earned","clean","done","timely","first_pass","errors"] as const)totals[key]+=a[key];
    }
    return totals;
  }),[data,people,practice,today,year]);
  const prior=rows.slice(1).filter(r=>r.done);
  const fields=["Year","Scheduled","Approved","Per week","Performance","Clean hours","On time","First pass","Client errors"];
  const table=rows.map(r=>[String(r.yr)+(r.yr===year?" YTD":""),hours(r.paid),...r.done?
    [hours(r.earned),hours(r.earned/r.weeks),ratio(r.earned,r.paid),hours(r.clean),ratio(r.timely,r.done),ratio(r.first_pass,r.done),String(r.errors)]:
    ["No approvals","—","—","—","—","—","—"]]);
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
