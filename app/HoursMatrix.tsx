"use client";

import {useState, type FormEvent} from "react";
import {ChevronDown, ChevronRight, Plus, SlidersHorizontal} from "lucide-react";
import {coreMeasures, indicatorValue, inside, ratingNames, summary, type Indicator, type Job, type Person, type Rating, type Span} from "../lib/performanceHours";

type Row=ReturnType<typeof summary>&{p:Person};
type Save=(action:string,params:Record<string,unknown>)=>Promise<void>;
const h=(n:number)=>Number(n.toFixed(2)).toLocaleString("en-US")+" h";
const tones=Object.keys(ratingNames) as Rating[];
const fmt=(value:number,of:number)=>of?Math.round(100*value/of)+"%":"—";
const sorters={
  Name:(a:Row,b:Row)=>a.p.name.localeCompare(b.p.name),
  "Available hours":(a:Row,b:Row)=>b.delta-a.delta,
  "Approved / target":(a:Row,b:Row)=>b.earned/(b.paid||Infinity)-a.earned/(a.paid||Infinity),
  "Late jobs":(a:Row,b:Row)=>b.done-b.timely-(a.done-a.timely),
  "3+ checks":(a:Row,b:Row)=>b.repeats-a.repeats,
  "Client errors":(a:Row,b:Row)=>b.errors-a.errors
};

export function IndicatorSettings({items,save,busy}:{items:Indicator[];save:Save;busy:boolean}){
  function add(e:FormEvent<HTMLFormElement>){
    e.preventDefault();
    const name=String(new FormData(e.currentTarget).get("name")||"").trim();
    if(name)void save("add_indicator",{id:crypto.randomUUID(),name});
  }
  return <section className="hp-card hi-settings">
    <header><h3>Performance indicators</h3><small>Owner settings</small></header>
    <div className="hi-rules">{coreMeasures.map((m,i)=><div key={m.id}><b>{m.name}</b>
      {(i===0?["Early or on time","","1 day late","2+ days late"]:i===1?["First pass","Second pass","3 checks","4+ checks"]:
        ["No error","Scope change","Minor","Major / critical"]).map((value,k)=>value&&<span key={k} className={"hp-badge hp-"+tones[k]}>{value}</span>)}</div>)}</div>
    <p>Reviewers rate additional indicators independently. Hiding one preserves its past ratings.</p>
    {items.map(i=><div key={i.id} className="hp-line"><b>{i.name}</b><button disabled={busy} onClick={()=>void save("set_indicator",{id:i.id,active:!i.active})}>{i.active?"Archive":"Restore"}</button></div>)}
    <form onSubmit={add} className="hp-tools"><label>New indicator<input name="name" placeholder="e.g. Drawing clarity" maxLength={40} required/></label>
      <button type="submit" disabled={busy} className="hp-solid"><Plus size={14}/>Add indicator</button></form>
    <RatingKey/>
  </section>
}
function RatingKey(){
  return <div className="hi-key">{tones.map(t=><span key={t}><i className={"hw-"+t}/>{ratingNames[t]}</span>)}<span><i className="hw-quiet"/>Unrated / open</span></div>
}
export function RateFields({items,job}:{items:Indicator[];job:Job}){
  const [values,set]=useState<Record<string,string>>({...job.ratings});
  return <>{items.filter(i=>i.active).map(i=><div key={i.id} className="hi-rate" role="group" aria-label={i.name}><b>{i.name}</b>
    <div className="hw-ratings">{[...tones,"" as const].map(t=><button type="button" key={t} aria-pressed={(values[i.id]||"")===t}
      className={"hp-"+(t||"quiet")} onClick={()=>set({...values,[i.id]:t})}>{t?ratingNames[t]:"Unrated"}</button>)}</div>
    <input type="hidden" name={"rating-"+i.id} value={values[i.id]||""}/></div>)}</>
}
export function IndicatorStack({job,measures,today}:{job:Job;measures:Indicator[];today:string}){
  return <div className="hi-stack">{measures.map(m=>{
    const [label,tone]=indicatorValue(job,m.id,today);
    return <div key={m.id}><span>{m.name}</span><i className={"hw-"+tone}/><b>{label}</b></div>;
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
  const show=visible.length?visible:coreMeasures.slice(0,2);
  const excluded=visible.length?hidden:measures.slice(2).map(m=>m.id);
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
    <div className="hi-guide"><RatingKey/><small>Job width follows budgeted hours. Select a job for details.</small></div>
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
              const cells=show.map(m=>indicatorValue(j,m.id,today));
              const info=[j.job,j.milestone,h(j.budget),...show.map((m,k)=>m.name+" · "+cells[k][0])].join(" / ");
              return <button key={j.id} className="hi-project" aria-label={info} title={info} style={{flexGrow:j.budget}} onClick={()=>view(j)}>
                <span><b>{j.job}</b><small>{h(j.budget)}</small></span>
                {cells.map(([label,tone],k)=><i className={"hi-bar hw-"+tone} key={show[k].id}>{compact?"":label}</i>)}
              </button>
            })}
            {(!parts.length||gap>0&&booked===r.assigned)&&<div className="hi-gap" style={{flexGrow:gap||1}} title={h(gap)+" free"}>{!parts.length?(r.paid?h(gap)+" open":"Off schedule"):h(gap)+" free"}</div>}
          </div>
        </div>
        {current&&<div className="hi-expanded"><div className="hp-tools">
          <b>{r.p.name}</b><small>Clocked {h(r.presence)} · Effective {h(r.net)} · Pending {h(r.pending)}</small>
          <button onClick={()=>inspect(r.p.id)}>Compare employee</button><button onClick={()=>open(r.p.id)}>All assignments</button>
        </div>
        <div className="hp-table"><table><thead><tr><th>Project / milestone</th><th>Due</th><th>Completed</th><th>Budget</th><th>Approved</th>{measures.map(m=><th key={m.id}>{m.name}</th>)}</tr></thead>
          <tbody>{parts.map(j=><tr key={j.id}><td><button onClick={()=>view(j)}>{j.job}</button><small>{j.milestone}</small></td><td>{j.due}</td><td>{j.finished||"—"}</td><td>{h(j.budget)}</td>
            <td>{j.credit===null?"—":h(j.credit)}</td>{measures.map(m=>{const [label,tone]=indicatorValue(j,m.id,today);return <td key={m.id}><span className={"hp-badge hp-"+tone}>{label}</span></td>})}</tr>)}</tbody>
        </table></div></div>}
      </div>
    })}</div>
    {!list.length&&<p>No employees match this search.</p>}
    <small>Includes work planned, submitted or approved during the period. Open work from earlier periods remains in Projects.</small>
  </section>;
}
