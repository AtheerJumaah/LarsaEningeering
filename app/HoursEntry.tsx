"use client";

import { useState, type FormEvent } from "react";
import { ArrowRight, CheckCircle2, Clock3, FilePenLine, Plus, Trash2 } from "lucide-react";
import { days, inside, periodOf, summary, timing, type Draft, type Intake, type Job, type Snapshot, type Span } from "../lib/performanceHours";

type Save=(action:string,input:Record<string,unknown>)=>Promise<void>;
const kinds=["Design","Analysis","Structural drawing","Architectural drawing","Review","Coordination","Site work","Other"];
const h=(v:number)=>Number(v.toFixed(2))+" h";
export function WorkFields({defaults}:{defaults?:Partial<Job>}){
  return <>
    <label>Client code<input name="client_code" maxLength={60} placeholder="Optional" defaultValue={defaults?.client_code||""}/></label>
    <label>Work type<select name="work_type" defaultValue={defaults?.work_type||"Design"}>{kinds.map(k=><option key={k}>{k}</option>)}</select></label>
    <label>Discipline<input name="discipline" maxLength={80} placeholder="Steel, timber, architecture…" defaultValue={defaults?.discipline||""}/></label>
  </>;
}

export function HoursEntry({board,actor,span,today,initial,save,busy,history}:{
  board:Snapshot;actor:string;span:Span;today:string;initial?:string;save:Save;busy:boolean;history:(job:Job)=>void;
}){
  const mine=board.jobs.filter(j=>j.person===actor);
  const available=mine.filter(j=>j.status==="assigned"||j.status==="returned");
  const drafts=board.drafts??[];
  const [choice,pick]=useState(initial||"");
  const [draftId,edit]=useState("");
  const [nonce,reset]=useState(0);
  const job=available.find(j=>j.id===choice);
  const draft=drafts.find(d=>d.id===draftId);
  function open(id:string,d?:Draft){pick(id);edit(d?.id||"");reset(x=>x+1)}
  const person=board.people.find(p=>p.id===actor);
  const totals=summary(person?[person]:[],mine,[],span);
  return <div className="hw-entry">
    <section className="hp-card"><header><div><small>{person?.name}</small><h3>My assignments</h3></div>
      <button className="hp-solid" onClick={()=>open("")}><Plus size={15}/>New entry</button></header>
      <div className="hw-tally"><span>Booked<b>{h(totals.assigned)}</b></span><span>In review<b>{h(totals.pending)}</b></span><span>Approved<b>{h(totals.earned)}</b></span></div>
      {drafts.length>0&&<><h4>Drafts · {drafts.length}</h4>{drafts.map(d=><div className="hw-draft" key={d.id}>
        <button onClick={()=>open(d.body.assignment||"",d)}><FilePenLine size={15}/>{d.body.job} · {d.body.milestone||"Continue"}</button>
        <button aria-label="Discard draft" disabled={busy} onClick={()=>void save("discard",{draft_id:d.id})}><Trash2 size={14}/></button></div>)}</>}
      <h4>To claim · {available.length}</h4>
      {!available.length&&<p>No open assignments in this period. Use New entry for work outside the plan.</p>}
      {available.map(j=><button className="hw-choice" key={j.id} aria-pressed={j.id===choice} onClick={()=>open(j.id)}>
        <span><b>{j.job}</b><small>{j.milestone}</small></span>
        <span><b>{h(j.budget)}</b><small>{j.status==="returned"?"Correction":timing(j,today)[0]}</small></span>
      </button>)}
      <h4>Submitted work</h4>
      {mine.filter(j=>["claimed","approved"].includes(j.status)).slice(0,10).map(j=>
        <button key={j.id} className="hw-choice" onClick={()=>history(j)}><span><b>{j.job}</b><small>{j.milestone}</small></span>
          <span>{j.status==="claimed"?<Clock3 size={15}/>:<CheckCircle2 size={15}/>} {j.status==="claimed"?"In review":h(j.credit||0)}</span></button>)}
    </section>
    {choice&&!job?<section className="hp-card"><h3>Assignment unavailable</h3><p>Check the selected period or choose a current assignment.</p></section>:
      <EntryForm key={nonce} job={job} draft={draft} board={board} today={today} span={span} actor={actor} busy={busy} save={save}/>}
  </div>
}

function EntryForm({job,draft,board,today,span,actor,busy,save}:{
  job?:Job;draft?:Draft;board:Snapshot;today:string;span:Span;actor:string;busy:boolean;save:Save;
}){
  const b=draft?.body;
  const date=span.to<today?span.to:today;
  const [completed,setCompleted]=useState(b?.submitted||date);
  const [start,setStart]=useState(job?.planned||b?.planned||(span.from<date?span.from:date));
  const [budget,setBudget]=useState(b?.requested||String(job?.budget??b?.budget??""));
  const [id]=useState(()=>crypto.randomUUID());
  const lock=board.locks?.find(w=>days(w.starts,completed)>=0&&days(w.starts,completed)<7);
  const fixed=Boolean(job&&(job.rounds||job.employee_entry));
  const [draftKey]=useState(()=>crypto.randomUUID());
  function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault();
    const action=(e.nativeEvent as SubmitEvent).submitter?.getAttribute("value")==="draft"?"draft":job?"claim":"entry";
    const details=Object.fromEntries(new FormData(e.currentTarget));
    void save(action,{...details,person:actor,assignment:job?.id||"",id:job?.id||id,version:job?.version,draft_id:draft?.id,draftKey});
  }
  return <section className="hp-card">
    <header><div><small>{job?"Assigned work":"Outside the work plan"}</small><h3>{job?"Claim assigned hours":"Add my hours"}</h3></div>
      {job&&<b>{h(job.budget)} assigned</b>}</header>
    {job?.note&&<p className="hw-warning">{job.note}</p>}
    {!job&&<p>Select an assignment on the left for planned work. A new entry requires an independent review.</p>}
    <form onSubmit={submit} className="hw-fields">
      <label>Job number<input name="job" required readOnly={!!job} maxLength={60} defaultValue={job?.job||b?.job} placeholder="Job number or project"/></label>
      <WorkFields defaults={b??job}/>
      <label className="hw-wide">Deliverable / milestone<input name="milestone" required maxLength={160} readOnly={!!job} defaultValue={job?.milestone||b?.milestone} placeholder="What did you complete?"/></label>
      <label>Planned date<input type="date" name="planned" required value={start} readOnly={!!job} max={today} onChange={e=>setStart(e.target.value)}/></label>
      <label>Original deadline<input type="date" name="due" required min={start} readOnly={!!job} defaultValue={job?.due||b?.due||date}/></label>
      <label>Completed on<input type="date" name="submitted" required min={job?.submitted||start} max={today} value={completed} onChange={e=>setCompleted(e.target.value)}/></label>
      <label>Hours spent<input type="number" step=".25" min=".25" max="10000" required name="spent" defaultValue={b?.spent||job?.spent||""} placeholder="Actual project time"/></label>
      <label>Hours to claim<input type="number" required step=".25" min=".25" max={job?.budget??168} readOnly={fixed} name={job?"requested":"budget"} value={budget} onChange={e=>setBudget(e.target.value)}/></label>
      <div className="hw-equation"><small>{job?"Still assigned after claim":"Pending approval"}</small>
        <b>{h(job?Math.max(0,job.budget-Number(budget)):Number(budget))}</b></div>
      {lock&&<label className="hw-wide hw-warning">Closed week · {lock.reason}<input name="late_reason" required maxLength={800} placeholder="Reason for the late entry" defaultValue={b?.late_reason}/></label>}
      <label className="hw-wide">Deliverable link or notes<textarea name="note" maxLength={800} defaultValue={b?.note||job?.evidence||""} placeholder="Add the drawing, calculation reference or review notes"/></label>
      <div className="hp-tools hw-wide"><button type="submit" value="draft" formNoValidate disabled={busy}>Save draft</button>
        <button type="submit" value="send" className="hp-solid" disabled={busy}>{job?.status==="returned"?"Resubmit for review":"Submit for approval"}<ArrowRight size={14}/></button></div>
    </form>
  </section>
}

export function SplitPlan({source,board,viewer,save,busy}:{source:Intake;board:Snapshot;viewer:string;save:Save;busy:boolean}){
  const team=board.teams.find(t=>t.id===source.team);
  const people=board.people.filter(p=>team?.ids?.includes(p.id)&&(board.admin||p.id!==viewer));
  const week=periodOf(source.planned,"Week",board.firstDay);
  const row=(i:number)=>({id:crypto.randomUUID(),person:people[i%people.length]?.id||"",milestone:source.milestone+" "+(i+1),budget:""});
  const [parts,set]=useState(()=>[row(0),row(1)]);
  const left=source.remaining-parts.reduce((sum,r)=>sum+Number(r.budget),0);
  const update=(i:number,patch:Partial<typeof parts[number]>)=>set(parts.map((p,n)=>i===n?{...p,...patch}:p));
  return <form onSubmit={e=>{e.preventDefault();void save("distribute",{job:source.job,source:source.id,planned:source.planned,due:source.due,parts})}}>
    <p>{source.job} · {team?.name} · {source.planned} → {source.due}</p>
    <div className="hw-tally"><span>Available<b>{h(source.remaining)}</b></span><span>Allocated<b>{h(source.remaining-left)}</b></span><span>{left<0?"Over budget":"Remaining"}<b>{h(Math.abs(left))}</b></span></div>
    {parts.map((p,i)=>{
      const who=people.find(r=>r.id===p.person);
      const booked=who?summary([who],board.jobs,[],week).assigned:0;
      const next=booked+parts.filter(q=>q.person===p.person).reduce((n,q)=>n+Number(q.budget),0);
      return <div key={p.id} className="hw-split">
        <label>Employee<select required value={p.person} onChange={e=>update(i,{person:e.target.value})}>{people.map(x=><option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
        <label>Hours<input type="number" min=".25" step=".25" max="168" required value={p.budget} onChange={e=>update(i,{budget:e.target.value})}/></label>
        <button type="button" aria-label="Remove allocation" disabled={parts.length===1} onClick={()=>set(parts.filter(q=>q.id!==p.id))}><Trash2 size={15}/></button>
        <label className="hw-wide">Milestone<input value={p.milestone} required maxLength={160} onChange={e=>update(i,{milestone:e.target.value})}/></label>
        {who&&inside(source.planned,week)&&<small className="hw-wide">{h(booked)} booked → {h(next)} after allocation for the week starting {week.from}</small>}
      </div>
    })}
    <div className="hp-tools"><button type="button" disabled={parts.length>=40} onClick={()=>set([...parts,row(parts.length)])}>Add allocation</button>
    <button className="hp-solid" disabled={busy||left<0||!people.length} type="submit">Save allocations</button></div>
  </form>
}
