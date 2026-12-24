"use client";

import {useState} from "react";
import {ChevronDown, ChevronRight, Plus, SlidersHorizontal} from "lucide-react";
import { categoriesOf, measureResult, swatch, inside, summary, colors, type Indicator, type Job, type Person, type Span } from "../lib/performanceHours";

type Row=ReturnType<typeof summary>&{p:Person};
const h=(n:number)=>Number(n.toFixed(2)).toLocaleString("en-US")+" h";
const fmt=(value:number,of:number)=>of?Math.round(100*value/of)+"%":"—";
const sorters={
  Name:(a:Row,b:Row)=>a.p.name.localeCompare(b.p.name),
  "Available hours":(a:Row,b:Row)=>b.delta-a.delta,
  "Approved / target":(a:Row,b:Row)=>b.earned/(b.paid||Infinity)-a.earned/(a.paid||Infinity),
  "Late jobs":(a:Row,b:Row)=>b.done-b.timely-(a.done-a.timely),
  "3+ checks":(a:Row,b:Row)=>b.repeats-a.repeats,
  "Client errors":(a:Row,b:Row)=>b.errors-a.errors
};

export function RateFields({items,job}:{items:Indicator[];job:Job}){
  const [values,set]=useState<Record<string,string>>({...job.ratings});
  return <>{items.filter(i=>i.active).map(i=>{
    const prior=i.retired?.find(c=>c.id===values[i.id]);
    return <div key={i.id} className="hi-rate" role="group" aria-label={i.name}><b>{i.name}</b>
      {prior&&<small>Previous rating · {prior.label} (retired)</small>}
      <div className="hw-ratings">{[...categoriesOf(i),{id:"",label:"Unrated",color:colors.quiet}].map(c=>
        <button type="button" key={c.id} aria-pressed={(values[i.id]||"")===c.id}
          style={swatch(c.color)} onClick={()=>set({...values,[i.id]:c.id})}>{c.label}</button>)}</div>
      <input type="hidden" name={"rating-"+i.id} value={values[i.id]||""}/>
    </div>
  })}</>
}

export function MeasureBadge({job,measure,today}:{job:Job;measure:Indicator;today:string}){
  const result=measureResult(job,measure,today);
  return <span className="hp-badge" title={measure.name} style={swatch(result.color)}>{result.label}</span>;
}

export function IndicatorStack({job,measures,today}:{job:Job;measures:Indicator[];today:string}){
  return <div className="hi-stack">{measures.map(m=>{
    const {label,color}=measureResult(job,m,today);
    return <div key={m.id}><span>{m.name}</span><i style={{backgroundColor:color}}/><b>{label}</b></div>;
  })}</div>
}

export function HoursMatrix({rows,jobs,measures,span,today,view,inspect,open,manage,company,hidden,hide,compact,condense}:{
  hidden:string[];hide:(ids:string[])=>void;compact:boolean;condense:(value:boolean)=>void;
  rows:Row[];jobs:Job[];measures:Indicator[];span:Span;today:string;company:boolean;
  view:(job:Job)=>void;inspect:(id:string)=>void;open:(id:string)=>void;manage?:()=>void;
}){
  const [order,sort]=useState<keyof typeof sorters>("Name");
  const [query,search]=useState("");
  const [expanded,expand]=useState("");
  const [pick,select]=useState(false);
  const visible=measures.filter(m=>!hidden.includes(m.id));
  const show=visible.length?visible:measures;
  const excluded=visible.length?hidden:[];
  const list=rows.filter(r=>(r.p.name+" "+(r.p.department||"")).toLowerCase().includes(query.trim().toLowerCase())).sort(sorters[order]);
  const grouped=new Map<string,Job[]>();
  for(const j of jobs){
    if(j.status==="cancelled"||!(inside(j.planned,span)||inside(j.finished,span)||inside(j.submitted,span)))continue;
    if(!grouped.has(j.person))grouped.set(j.person,[]);
    grouped.get(j.person)!.push(j);
  }
  const heading=company?"Company performance":rows.length===1?rows[0].p.name:"Employee performance";
  return <section className="hp-card hi-matrix" aria-label="Employee performance board">
    <header><div className="hi-heading"><h3>{heading}</h3><small>{list.length} {list.length===1?"person":"people"}</small></div>
      <div className="hp-tools hw-noprint">
        <input type="search" aria-label="Search employee" placeholder="Search employee" value={query} onChange={e=>search(e.target.value)}/>
        <select aria-label="Sort employees" value={order} onChange={e=>sort(e.target.value as keyof typeof sorters)}>{Object.keys(sorters).map(x=><option key={x}>{x}</option>)}</select>
        <button aria-expanded={pick} onClick={()=>select(!pick)}><SlidersHorizontal size={14}/>Indicators · {show.length}</button>
        <button aria-pressed={compact} onClick={()=>condense(!compact)}>{compact?"Show labels":"Compact"}</button>
      </div>
    </header>
    {pick&&<div className="hi-pick hw-noprint">{measures.map(m=><label key={m.id}>
      <input type="checkbox" checked={show.includes(m)} disabled={show.length===1&&show.includes(m)} onChange={e=>hide(e.target.checked?excluded.filter(x=>x!==m.id):[...excluded,m.id])}/>{m.name}</label>)}
      {manage&&<button onClick={manage}><Plus size={14}/>Manage indicators</button>}
    </div>}
    <div className="hi-guide">
      <details><summary>Color key</summary>{show.map(m=><div key={m.id} className="hi-key"><b>{m.name}</b>
        {categoriesOf(m).map(c=><span key={c.id}><i style={{backgroundColor:c.color}}/>{c.label}</span>)}</div>)}
        <div className="hi-key"><span><i style={{backgroundColor:colors.quiet}}/>Unrated or pending</span></div>
      </details>
      <small>Job width follows budgeted hours. Select a job for details.</small>
    </div>
    <div className="hi-grid hi-header"><span>Employee</span><span>Approved / target</span><span>Indicator</span><span>Projects · budgeted hours</span></div>
    <div className="hi-list">{list.map(r=>{
      const parts=grouped.get(r.p.id)||[];
      const current=expanded===r.p.id;
      const booked=parts.reduce((n,j)=>n+j.budget,0);
      const gap=Math.max(0,r.paid-r.assigned);
      return <div className="hi-person" key={r.p.id}>
        <div className={"hi-grid"+(compact||!parts.length?" hi-short":"")}>
          <button className="hi-who" aria-expanded={current} onClick={()=>expand(current?"":r.p.id)}>
            {current?<ChevronDown size={15}/>:<ChevronRight size={15}/>}<span>{r.p.name}<small>{parts.length} {parts.length===1?"job":"jobs"} · {h(r.assigned)} assigned</small></span>
          </button>
          <div className="hi-hours"><b>{h(r.earned)} / {h(r.paid)}</b>
            {(r.p.leaveHours||0)>0&&<small>−{h(r.p.leaveHours!)} approved leave</small>}
            <small>{fmt(r.earned,r.paid)}{r.delta<0?" · "+h(-r.delta)+" over":r.delta>0?" · "+h(r.delta)+" free":r.paid?" · Fully assigned":" · Off"}</small>
          </div>
          <div className="hi-labels">{parts.length>0&&show.map(m=><span title={m.name} key={m.id}>{m.name}</span>)}</div>
          <div className={"hi-projects"+(compact?" hi-mini":"")} role="group" aria-label={r.p.name+" projects"}>
            {parts.map(j=>{
              const cells=show.map(m=>measureResult(j,m,today));
              const info=[j.job,j.milestone,h(j.budget),...show.map((m,k)=>m.name+" · "+cells[k].label)].join(" / ");
              return <button key={j.id} className="hi-project" aria-label={info} title={info} style={{flexGrow:j.budget}} onClick={()=>view(j)}>
                <span><b>{j.job}</b><small>{h(j.budget)}</small></span>
                {cells.map(({label,color},k)=><i className="hi-bar" style={swatch(color)} key={show[k].id}>{compact?"":label}</i>)}
              </button>
            })}
            {(!parts.length||gap>0&&booked===r.assigned)&&<div className="hi-gap" style={{flexGrow:gap||1}} title={h(gap)+" free"}>{!parts.length?(r.paid?h(gap)+" open":"Off schedule"):h(gap)+" free"}</div>}
          </div>
        </div>
        {current&&<div className="hi-expanded"><div className="hp-tools">
          <b>{r.p.name}</b><small>Clocked {h(r.presence)} · Effective {h(r.net)} · Pending {h(r.pending)}</small>
          <button onClick={()=>inspect(r.p.id)}>Compare employee</button><button onClick={()=>open(r.p.id)}>All assignments</button>
        </div>
        <div className="hp-table"><table><thead><tr><th>Project / milestone</th><th>Due</th><th>Completed</th><th>Budget</th><th>Approved</th>{show.map(m=><th key={m.id}>{m.name}</th>)}</tr></thead>
          <tbody>{parts.map(j=><tr key={j.id}><td><button onClick={()=>view(j)}>{j.job}</button><small>{j.milestone}</small></td><td>{j.due}</td><td>{j.finished||"—"}</td><td>{h(j.budget)}</td>
            <td>{j.credit===null?"—":h(j.credit)}</td>{show.map(m=><td key={m.id}><MeasureBadge job={j} measure={m} today={today}/></td>)}</tr>)}</tbody>
        </table></div></div>}
      </div>
    })}</div>
    {!list.length&&<p>No employees match this search.</p>}
    <small>Includes work planned, submitted or approved during the period. Open work from earlier periods remains in Projects.</small>
  </section>;
}
