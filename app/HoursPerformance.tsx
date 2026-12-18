"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, CheckCircle2, Download, Plus, RefreshCw, ShieldCheck, X } from "lucide-react";
import { attendanceDateKey } from "../lib/attendance-timezone.mjs";
import { getSupabaseClient } from "../lib/supabase/client";
import { staffing, loadByWeek, type Intake, checks, days, fault, inside, offset, pct, periodOf, summary, timing, trend,
  type Job, type Period, type Score, type Session, type Snapshot, type Span } from "../lib/performanceHours";
import "./hours-performance.css";

const number = (x:number)=>Number(x.toFixed(2)).toLocaleString("en-US");
const hrs = (x:number)=>number(x)+" h";
const percent = (a:number,b:number)=>b>0?number(100*a/b)+"%":"—";
const display = (d:string)=>new Date(d+"T12:00:00Z").toLocaleDateString("en-US",{day:"numeric",month:"short",timeZone:"UTC"});
const dateTitle = (s:Span)=>display(s.from)+(s.from.slice(0,4)!==s.to.slice(0,4)?" "+s.from.slice(0,4):"")+" – "+display(s.to)+", "+s.to.slice(0,4);
const pending = (j:Job)=>j.status==="claimed";
const open = (j:Job)=>j.status==="assigned"||j.status==="returned";
const delivery = (j:Job)=>j.finished&&j.finished>j.due;
type Action="intake"|"withdraw"|"assign"|"revise"|"claim"|"return"|"approve"|"redline"|"cancel"|"reopen"|"capacity"|"grant"|"history";
type Dialog={action:Action; source?:Intake; job?:Job; person:string};
type Args=Record<string,unknown>;
type Props={
  viewer:{id:string;email?:string;name:string}; sessions:Session[]; firstDay:number; zone:string;
  access:{proof:string}; sendCode:(email:string)=>Promise<string|null|undefined>;
};
function Badge({value}:{value:string[]}){return <span className={"hp-badge hp-"+value[1]}>{value[0]}</span>}
function Bar({value,total}:{value:number;total:number}){
  return <div className="hp-bar"><i style={{width:Math.max(0,Math.min(100,pct(value,total)??0))+"%"}}/></div>;
}
function Card({title,aside,children}:{title:string;aside?:ReactNode;children:ReactNode}){
  return <section className="hp-card"><header><h3>{title}</h3>{aside}</header>{children}</section>;
}
function Stat({label,value,sub}:{label:string;value:string;sub:string}){
  return <article><small>{label}</small><b>{value}</b><span>{sub}</span></article>;
}
async function rpc(person:string,action:string,input:Args,proof:string,signal?:AbortSignal){
  const client=getSupabaseClient();
  if(!client) throw Error("The hours service needs a configured workspace.");
  const read=action==="read";
  const controller=new AbortController();
  const cancel=()=>controller.abort();
  if(signal?.aborted)throw Error("Cancelled");
  signal?.addEventListener("abort",cancel,{once:true});
  const timer=setTimeout(cancel,45000);
  const unavailable=read?"The hours report took too long to load. Try again.":action==="verify"
    ?"Verification could not be confirmed. Request a new code if needed."
    :"The server did not confirm the change. Close this form and refresh hours before trying again.";
  // Supabase may still be resolving the browser session when the deadline passes.
  const stopped=new Promise<never>((_,reject)=>controller.signal.addEventListener("abort",()=>reject(Error(unavailable)),{once:true}));
  const request=()=>client.rpc("performance_hours",{p_person:person,p_action:action,p_input:input,p_proof:proof})
    .abortSignal(controller.signal);
  try{
    let result=await Promise.race([request(),stopped]);
    // Only reads are safe to repeat. Never replay a code, a claim or a review.
    const transient=()=>[0,502,503,504].includes(result.status)||result.error?.code==="57014";
    if(read&&transient()&&!controller.signal.aborted){
      await Promise.race([new Promise(resolve=>setTimeout(resolve,1200)),stopped]);
      if(!controller.signal.aborted)result=await Promise.race([request(),stopped]);
    }
    if(transient()||controller.signal.aborted)throw Error(unavailable);
    const {data,error}=result;
    if(error?.code==="PGRST202") throw Error("Hours Performance is awaiting database setup.");
    if(error?.code==="23505") throw Error("This milestone already exists for that employee and date. Refresh to see it.");
    if(error||data?.error||!data) throw Error(error?.message||data?.error||"Could not reach the hours service.");
    return data;
  }finally{
    clearTimeout(timer);
    signal?.removeEventListener("abort",cancel);
  }
}
export function HoursPerformance({viewer,sessions,firstDay,zone,access,sendCode}:Props){
  const today=attendanceDateKey(new Date(),zone);
  const [mode,setMode]=useState<Period>("Week");
  const [anchor,setAnchor]=useState(today);
  const [custom,setCustom]=useState<Span>(()=>periodOf(today,"Week",firstDay));
  const span=useMemo(()=>mode==="Custom"?custom:periodOf(anchor,mode,firstDay),[mode,anchor,custom,firstDay]);
  const valid=Boolean(span.from&&span.to&&span.from<=span.to&&days(span.from,span.to)<=365);
  const [verified,setVerified]=useState(Boolean(access.proof));
  const [sent,setSent]=useState(false);
  const [snapshot,setSnapshot]=useState<Snapshot|null>(null);
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const [busy,setBusy]=useState(false);
  const [revision,reload]=useState(0);
  const [slow,setSlow]=useState(false);
  const [dialog,show]=useState<Dialog|null>(null);
  const inflight=useRef(false);
  const fail=useCallback((e:unknown)=>{
    const message=e instanceof Error?e.message:"Connection interrupted. Refresh before retrying.";
    if(message.includes("HOURS_VERIFY")){
      access.proof="";setVerified(false);setSent(false);setSnapshot(null);show(null);setError("Please verify your account again.");
    } else setError(message);
  },[access]);
  useEffect(()=>{
    if(!verified||!valid)return;
    const request=new AbortController();
    setSlow(false);setError("");setSnapshot(null);
    const timer=setTimeout(()=>setSlow(true),4500);
    rpc(viewer.id,"read",span,access.proof,request.signal)
      .then(v=>{if(!request.signal.aborted)setSnapshot(v)})
      .catch(e=>{if(!request.signal.aborted)fail(e)})
      .finally(()=>clearTimeout(timer));
    return ()=>{clearTimeout(timer);request.abort()};
  },[verified,valid,span,revision,access,viewer.id,fail]);
  async function execute(action:string,input:Args={}){
    if(inflight.current)return;
    inflight.current=true;setBusy(true);setError("");setNotice("");
    try{
      if(action==="send"){
        if(!viewer.email)throw Error("A verified staff email is required.");
        const problem=await sendCode(viewer.email);
        if(problem)throw Error(problem);
        setSent(true);setNotice("Check your email for a six-digit code.");
      }else if(action==="verify"){
        const response=await rpc(viewer.id,"verify",input,"");
        access.proof=response.proof;setVerified(true);setNotice("");
      }else{
        await rpc(viewer.id,action,input,access.proof);
        show(null);setNotice("Saved to Hours Performance.");reload(x=>x+1);
      }
    }catch(e){fail(e)}
    finally{inflight.current=false;setBusy(false)}
  }
  const [tab,setTab]=useState("Overview");
  const [employee,select]=useState(viewer.id);
  const [scope,groupBy]=useState("all");
  const [benchmark,compare]=useState("company");
  const [search,find]=useState("");
  const [filter,choose]=useState("All");
  const [focus,setFocus]=useState<Span|null>(null);
  function chooseTab(value:string){setTab(value);choose("All");find("");setFocus(null);setNotice("")}
  function openForm(action:Action,person:string,job?:Job){setError("");setNotice("");show({action,person,job})}
  function shift(dir:number){
    const next=offset(dir===1?span.to:span.from,dir);
    if(mode==="Custom"){
      const step=dir*(days(span.from,span.to)+1);
      setCustom({from:offset(span.from,step),to:offset(span.to,step)});
    }else setAnchor(next);
    setFocus(null);
  }
  const banner=<>{error&&!dialog&&<p role="alert" className="hp-error">{error}</p>}{notice&&<p role="status" className="hp-notice">{notice}</p>}</>;
  if(!verified)return <div className="native-scroll hp"><section className="hp-card hp-verify">
    <ShieldCheck size={30}/><h2>Hours Performance</h2><p>Verify your work email to open assignments, claim completed hours and see performance comparisons.</p>
    <strong>{viewer.email}</strong>{banner}
    {sent&&<form onSubmit={e=>{e.preventDefault();void execute("verify",{code:new FormData(e.currentTarget).get("code")})}}>
      <label>Verification code<input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required /></label>
      <button className="hp-solid" disabled={busy}>Verify and open</button></form>}
    <button type="button" className={sent?"":"hp-solid"} onClick={()=>execute("send")} disabled={busy}>{sent?"Resend code":"Send code"}</button>
  </section></div>;

  const toolbar=<div className="hp-tools">
    <div className="hp-switch">{(["Week","Month","Quarter","Year","Custom"] as Period[]).map(p=>
      <button key={p} aria-pressed={mode===p} onClick={()=>{if(p==="Custom")setCustom(span);setMode(p);setFocus(null)}}>{p}</button>)}</div>
    <button aria-label="Previous period" disabled={!valid} onClick={()=>shift(-1)}><ArrowLeft size={15}/></button>
    {mode==="Custom"?<>
      <input type="date" aria-label="From" value={custom.from} onChange={e=>{setCustom({...custom,from:e.target.value});setFocus(null)}}/>
      <input type="date" aria-label="To" value={custom.to} onChange={e=>{setCustom({...custom,to:e.target.value});setFocus(null)}}/>
    </>:<input type="date" aria-label="Jump to date" value={anchor} onChange={e=>{if(e.target.value){setAnchor(e.target.value);setFocus(null)}}}/>}
    <button aria-label="Next period" disabled={!valid} onClick={()=>shift(1)}><ArrowRight size={15}/></button>
    <button onClick={()=>{setAnchor(today);if(mode==="Custom")setMode("Week");setFocus(null)}}>Today</button>
    <button aria-label="Refresh hours" onClick={()=>reload(x=>x+1)}><RefreshCw size={15}/></button>
  </div>;
  const header=<header className="hp-title"><div><small>Performance / Hours</small><h2>{valid?dateTitle(span):"Custom period"}</h2></div>{toolbar}</header>;
  if(!valid||!snapshot)return <div className="native-scroll hp">{header}{banner}
    {!valid?<p>Choose a valid range of up to 366 days.</p>:error?
      <button className="hp-solid" onClick={()=>reload(x=>x+1)}>Retry report</button>:
      <p role="status">{slow?"Still loading the report. You can switch periods while you wait.":"Loading hours…"}</p>}</div>;
  const data=snapshot;
  const names=new Map(data.people.map(p=>[p.id,p.name]));
  const group=data.groups.find(g=>g.code===scope);
  const roster=data.people.filter(p=>!group||group.ids?.includes(p.id));
  const selected=roster.length===1?roster[0].id:employee==="all"||!roster.some(p=>p.id===employee)?"all":employee;
  const people=selected==="all"?roster:roster.filter(p=>p.id===selected);
  const ids=new Set(people.map(p=>p.id));
  const peer=data.groups.find(g=>g.code===benchmark)??data.groups[0];
  const s=summary(people,data.jobs,sessions,span);
  const series=tab==="Overview"?trend(people,data.jobs,sessions,span,firstDay):[];
  const top=Math.max(1,...series.flatMap(row=>[row.assigned,row.earned,row.net]));
  const personRows=roster.map(p=>({p,...summary([p],data.jobs,sessions,span)})).sort((a,b)=>b.delta-a.delta);
  const canAssign=data.plan&&data.people.some(p=>data.admin||p.id!==viewer.id);
  const personId=people.length===1?people[0].id:viewer.id;
  const queue=data.jobs.filter(j=>pending(j)&&j.person!==viewer.id&&j.submitted&&j.submitted<=span.to);
  const tabs=["Overview","Projects",...(data.review?["Review"]:[]),...(data.people.length>1||data.admin?["Capacity"]:[]),...(data.admin?["Settings"]:[])];
  const rows=(tab==="Review"?queue:data.jobs.filter(j=>ids.has(j.person))).filter(j=>
    (!focus||[j.planned,j.finished,j.submitted].some(date=>inside(date,focus)))&&
    (filter==="All"||j.status===filter||(inside(j.finished,span)&&((filter==="Late"&&delivery(j))||(filter==="3+ checks"&&j.rounds>=3)||(filter==="Redlines"&&fault(j)))))&&
    [j.job,j.milestone,names.get(j.person)].join(" ").toLowerCase().includes(search.toLowerCase().trim()));
  function exportHours(){
    const content=[["Employee","From","To","Scheduled h","Assigned h","Open capacity h","Overload h","Presence h","Effective h","Claimed h","Approved h","Weekly avg h","Approved / scheduled","On time","First pass","Client errors"],
      ...personRows.filter(r=>tab==="Capacity"||ids.has(r.p.id)).map(r=>[r.p.name,span.from,span.to,r.paid,r.assigned,Math.max(r.delta,0),Math.max(-r.delta,0),r.presence,r.net,r.pending,r.earned,r.weekly,percent(r.earned,r.paid),percent(r.timely,r.done),percent(r.first_pass,r.done),r.errors])];
    const csv=content.map(row=>row.map(v=>'"'+(typeof v==="number"?String(+v.toFixed(3)):v.replace(/^(\s*[=+@-])/,"'$1")).replaceAll('"','""')+'"').join(",")).join("\r\n");
    const url=URL.createObjectURL(new Blob(["\uFEFF"+csv],{type:"text/csv;charset=utf-8"}));
    const link=document.createElement("a");link.href=url;link.download="Hours-"+span.from+"-"+span.to+".csv";link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  const intake=data.intake.filter(i=>!group||data.teams.some(t=>t.id===i.team&&(group.code==="team:"+t.id||group.code==="dept:"+t.department)));
  const plan=staffing(roster,data.jobs,intake,span);
  const weeks=tab==="Capacity"?loadByWeek(roster,data.jobs,intake,data.capacity,span,firstDay):[];
  const fullWeeks=weeks.filter(w=>days(w.from,w.to)===6&&w.capacity>0);
  const over=fullWeeks.filter(w=>w.gap<0);
  const surplus=fullWeeks.filter(w=>w.demand>0&&w.gap>0);
  const unbooked=fullWeeks.filter(w=>!w.demand);
  const canDraw=tab==="Overview"||tab==="Capacity";
  return <div className="native-scroll hp">
    {header}
    <nav className="hp-nav" aria-label="Hours Performance views">
      {tabs.map(t=><button key={t} aria-pressed={tab===t} onClick={()=>chooseTab(t)}>{t}{t==="Review"?" · "+queue.length:""}</button>)}
    </nav>
    {banner}
    {data.firstDay!==firstDay&&<p className="hp-error">The reporting calendar changed. Refresh Larsa Control before changing weekly schedules.</p>}
    <div className="hp-tools">
      {!["Settings","Review"].includes(tab)&&data.people.length>1&&<label>Scope
        <select value={group?.code||"all"} onChange={e=>{groupBy(e.target.value);select("all");setFocus(null)}}>
          <option value="all">{data.admin?"Company":"All visible employees"}</option>
          {data.groups.filter(g=>g.code!=="company"&&g.ids?.length).map(g=><option key={g.code} value={g.code}>{g.label}{g.ids?.length!==g.people?" · partial":""}</option>)}
        </select></label>}
      {["Overview","Projects"].includes(tab)&&<label>Employee
        <select value={selected} onChange={e=>{select(e.target.value);setFocus(null)}}>
          {roster.length>1&&<option value="all">All in scope</option>}
          {roster.map(p=><option key={p.id} value={p.id}>{p.id===viewer.id?"Me · ":""}{p.name}</option>)}
        </select></label>}
      {tab==="Overview"&&<label>Compare with
        <select value={peer?.code||""} onChange={e=>compare(e.target.value)}>
          {data.groups.map(g=><option key={g.code} value={g.code}>{g.label} · {g.people}</option>)}
          {!peer&&<option>No eligible group</option>}
        </select></label>}
      {tab==="Review"&&<p>All claims you can review through {span.to}. Your own claims are excluded.</p>}
      <div className="hp-actions">
        {canDraw&&<button onClick={exportHours}><Download size={14}/>CSV</button>}
        {canAssign&&["Capacity","Projects","Overview"].includes(tab)&&<button onClick={()=>openForm("assign",personId)}><Plus size={14}/>Assign work</button>}
        {canAssign&&data.teams.length>0&&tab==="Capacity"&&<button className="hp-solid" onClick={()=>openForm("intake",personId)}>Add incoming job</button>}
        {tab==="Overview"&&<button className="hp-solid" onClick={()=>{chooseTab("Projects");select(viewer.id);groupBy("all")}}>My assignments</button>}
      </div>
    </div>
    {tab==="Overview"&&<>
      <div className="hp-stats">
        <Stat label="Scheduled paid" value={hrs(s.paid)} sub="Contract capacity"/>
        <Stat label="Assigned" value={hrs(s.assigned)} sub={hrs(Math.abs(s.delta))+(s.delta<0?" over capacity":" available")}/>
        <Stat label="Clocked" value={hrs(s.presence)} sub={hrs(s.breaks)+" breaks"}/>
        <Stat label="Effective" value={hrs(s.net)} sub="Net timesheet hours"/>
        <Stat label="Performance" value={hrs(s.earned)} sub={hrs(s.pending)+" awaiting review"}/>
      </div>
      <div className="hp-pair">
        <Card title="Approved vs scheduled" aside={<strong>{percent(s.earned,s.paid)}</strong>}>
          <div className="hp-progress"><Bar value={s.earned} total={s.paid}/></div>
          <div className="hp-kpis">
            <div><b>{hrs(Math.abs(s.paid-s.earned))}</b><small>{s.paid>=s.earned?"To target":"Above target"}</small></div>
            <div><b>{hrs(s.weekly)}</b><small>Weekly average</small></div>
            <div><b>{s.net?number(s.earned/s.net):"—"}</b><small>Earned / effective h</small></div>
          </div>
          <p>{s.done} approved milestones · {s.flagged} flagged sessions · {s.live} live sessions</p>
          {mode==="Year"&&<p>Monthly average {hrs(s.earned/12)} · Annual total {hrs(s.earned)} · Includes empty months</p>}
        </Card>
        <Card title="Delivery & quality" aside={<button onClick={()=>chooseTab("Projects")}>Details</button>}>
          <div className="hp-kpis">
            <div><b>{percent(s.timely,s.done)}</b><small>On time or early</small></div>
            <div><b>{percent(s.first_pass,s.done)}</b><small>First pass</small></div>
            <div><b>{s.done?number(s.rounds/s.done):"—"}</b><small>Checks per job</small></div>
          </div>
          <div className="hp-tools">{[["Late",s.done-s.timely],["3+ checks",s.repeats],["Redlines",s.errors]].map(([name,count])=>
            <button key={name} onClick={()=>{chooseTab("Projects");choose(String(name))}}>{name} · {count}</button>)}</div>
          <p>{s.lateDays} total days late · {s.severe} major or critical client errors</p>
        </Card>
      </div>
      <Card title="Hours over time" aside={<small>Select a period to inspect work</small>}>
        <div className="hp-key"><span>Assigned</span><span>Effective</span><span>Approved</span></div>
        <div className="hp-chart">{series.map(r=><button key={r.from} title={dateTitle(r)+" · Assigned "+hrs(r.assigned)+" · Effective "+hrs(r.net)+" · Approved "+hrs(r.earned)}
          onClick={()=>{chooseTab("Projects");setFocus(r)}}>
          <strong>{number(r.earned)}</strong>
          <span>{[r.assigned,r.net,r.earned].map((v,i)=><i key={i} style={{height:(v/top*100)+"%"}}/>)}</span>
          <small>{display(r.from)}</small>
        </button>)}</div>
      </Card>
      {peer&&<Comparison main={s} title={people.length===1?people[0].name:"Selected group"} peer={peer} weeks={s.weeks} people={people.length}/>}
      <details className="hp-card"><summary>How the numbers work</summary>
        <p>Scheduled paid hours are a planning baseline, independent of payroll transactions. Each day carries one seventh of its weekly rate. A one-week adjustment overrides the contract.</p>
        <p>Assigned hours count on the planned date. Split work across milestones for jobs spanning multiple weeks. Approved hours count once, on the completion date confirmed by the reviewer. Delayed review does not shift delivery.</p>
        <p>Timesheet sessions follow {zone}. Effective hours exclude breaks and flagged time. Productivity can exceed 100%. Quality and delay remain visible separately. A dash means there is no denominator.</p>
        <p>Weekly average equals approved hours divided by calendar weeks in the selected period, including empty and partial weeks. Group rates use combined totals. Membership follows the current active roster. Small comparison groups can be hidden for privacy.</p>
      </details>
    </>}
    {tab==="Capacity"&&<>
      <div className="hp-stats">
        <Stat label="Team capacity" value={hrs(plan.capacity)} sub={plan.active+" scheduled employees"}/>
        <Stat label="Booked" value={hrs(plan.booked)} sub={plan.full+" of "+plan.active+" fully booked"}/>
        <Stat label="Unassigned" value={hrs(plan.waiting)} sub="Incoming work remaining"/>
        <Stat label="Total demand" value={hrs(plan.demand)} sub={percent(plan.demand,plan.capacity)+" of capacity"}/>
        <Stat label={!plan.demand?"Unbooked":plan.gap<0?"Shortfall":"Room for sales"} value={hrs(Math.abs(plan.gap))} sub={!plan.demand?"Confirm job intake first":number(Math.abs(plan.fte))+" full-time equivalents"}/>
      </div>
      <Card title="Staffing outlook" aside={<button onClick={()=>{setMode("Custom");setCustom({from:periodOf(today,"Week",firstDay).from,to:offset(periodOf(today,"Week",firstDay).from,55)})}}>Next 8 weeks</button>}>
        {!plan.demand?<p><strong>No work has been entered for this period.</strong> Confirm schedules and enter incoming jobs before using these hours for hiring or sales decisions.</p>:<>
        <p><strong>{plan.free>0&&plan.excess>0?"Rebalance first. ":plan.gap<0?"Demand exceeds capacity. ":plan.gap>0?"Capacity remains. ":"Capacity matches demand. "}</strong>
          {hrs(plan.free)} open across individuals · {hrs(plan.excess)} overloaded · up to {hrs(plan.rebalance)} movable before adding staff.</p>
        <p>{over.length} of {fullWeeks.length} full scheduled weeks over capacity · {surplus.length} with room.
          {unbooked.length>0?" Confirm job intake for "+unbooked.length+" unbooked "+(unbooked.length===1?"week":"weeks")+" before making a staffing decision.":fullWeeks.length<4?" Compare at least four full weeks before making a staffing decision.":over.length/fullWeeks.length>=0.75?" Review sustained demand, skills and hiring needs.":surplus.length/fullWeeks.length>=0.75?" Confirm the pipeline and review sales opportunities.":" Check peak weeks and redistribute work before changing headcount."}</p></>}
        {group&&group.ids?.length!==group.people&&<p className="hp-error">Partial team access. This view covers your authorized employees only. Check full-team totals before a staffing decision.</p>}
        <p>Each full-time equivalent represents 40 h/week. Counts use planned dates and current team membership. Confirm intake and skills before acting. Shared employees appear in each team and once company-wide.</p>
        <div className="hp-table"><table><thead><tr><th>Week</th><th>Capacity</th><th>Booked</th><th>Unassigned</th><th>Demand</th><th>Full</th><th>Balance</th></tr></thead>
        <tbody>{weeks.map(w=><tr key={w.from}><td><button onClick={()=>{setMode("Week");setAnchor(w.from)}}>{display(w.from)} – {display(w.to)}</button></td>
          <td>{hrs(w.capacity)}</td><td>{hrs(w.booked)}</td><td>{hrs(w.waiting)}</td><td>{hrs(w.demand)} · {percent(w.demand,w.capacity)}</td><td>{w.full}/{w.active}</td>
          <td><Balance delta={w.gap}/></td></tr>)}</tbody></table></div>
      </Card>
      {weeks.length>1&&<Card title="Weekly availability" aside={<small>Select a cell to open that employee’s work</small>}>
        <div className="hp-tools"><Badge value={["Hours free","quiet"]}/><Badge value={["Full","good"]}/><Badge value={["Over capacity","risk"]}/></div>
        <div className="hp-table hp-matrix"><table><thead><tr><th>Employee</th>
          {weeks.map(w=><th key={w.from}>{display(w.from)}</th>)}</tr></thead>
          <tbody>{personRows.map(({p})=><tr key={p.id}><td>{p.name}</td>
            {loadByWeek([p],data.jobs.filter(j=>j.person===p.id),[],data.capacity,span,firstDay).map(w=>
              <td key={w.from}><button title={p.name+" · "+dateTitle(w)+" · "+hrs(w.booked)+" assigned of "+hrs(w.capacity)}
                onClick={()=>{select(p.id);setMode("Week");setAnchor(w.from);chooseTab("Projects")}}>
                {!w.capacity&&!w.booked?"Off":<Balance delta={w.gap}/>}</button></td>)}</tr>)}</tbody></table></div>
      </Card>}
      <Card title="Work distribution" aside={<small>Most available first</small>}>
        <div className="hp-table"><table><thead><tr><th>Employee</th><th>Scheduled</th><th>Assigned</th><th>Availability</th><th>Effective</th><th>Approved</th><th>Performance</th><th>Actions</th></tr></thead>
          <tbody>{personRows.map(r=><tr key={r.p.id}><td><button onClick={()=>{select(r.p.id);chooseTab("Overview")}}>{r.p.name}</button></td>
            <td>{hrs(r.paid)}</td><td>{hrs(r.assigned)}<Bar value={r.assigned} total={r.paid}/></td><td>{!r.paid&&!r.assigned?"Off schedule":<Balance delta={r.delta}/>}</td>
            <td>{hrs(r.net)}</td><td>{hrs(r.earned)}</td><td>{percent(r.earned,r.paid)}</td><td><div className="hp-tools"><button onClick={()=>{select(r.p.id);chooseTab("Projects")}}>Jobs</button>
              {data.plan&&(data.admin||r.p.id!==viewer.id)&&<button onClick={()=>openForm("assign",r.p.id)}>Assign</button>}</div></td></tr>)}</tbody>
        </table></div>
      </Card>
      <Card title="Incoming work" aside={<small>Allocate all or part of a job</small>}>
        {!data.teams.length&&<p>No planning team is available in your scope. Check the organization chart.</p>}
        {intake.length===0?<p>No incoming jobs recorded for this period. Direct assignments are already in booked hours.</p>:
          intake.map(i=><div className="hp-line" key={i.id}>
            <div><b>{i.job} · {i.milestone}</b><small>{data.teams.find(t=>t.id===i.team)?.name} · {i.planned} → {i.due}</small></div>
            <span>{hrs(i.remaining)} of {hrs(i.budget)} remaining</span>
            {canAssign&&i.remaining>0&&<button onClick={()=>show({action:"assign",person:personId,source:i})}>Allocate</button>}
            {canAssign&&i.remaining===i.budget&&<button onClick={()=>show({action:"withdraw",person:personId,source:i})}>Withdraw</button>}
          </div>)}
      </Card>
    </>}
    {(tab==="Projects"||tab==="Review")&&<Card title={tab==="Review"?"Claims awaiting review":"Deliverables"} aside={<small>{rows.length} records</small>}>
      <div className="hp-tools">
        <input type="search" placeholder="Job, deliverable or employee" aria-label="Search work" value={search} onChange={e=>find(e.target.value)}/>
        {tab==="Projects"&&<select aria-label="Filter work" value={filter} onChange={e=>choose(e.target.value)}>
          {["All","assigned","claimed","returned","approved","cancelled","Late","3+ checks","Redlines"].map(f=><option key={f}>{f}</option>)}</select>}
        {focus&&<button onClick={()=>setFocus(null)}>{dateTitle(focus)} ×</button>}
      </div>
      <p>Includes open work carried forward. Only approved work earns hours. Delivery uses calendar days. Client changes are tracked separately from errors.</p>
      {!rows.length&&<p>No matching work. Change the filters or selected period.</p>}
      {rows.map(j=><article key={j.id} className="hp-job">
        <header><div><small>{names.get(j.person)} · {j.job}</small><h3>{j.milestone}</h3></div>
          <div><b>{j.credit===null?"—":hrs(j.credit)} / {hrs(j.budget)}</b><small>Approved / assigned</small></div>
        </header>
        <div className="hp-tools"><Badge value={[j.status,j.status==="returned"?"watch":"quiet"]}/>
          <Badge value={timing(j,today)}/><Badge value={checks(j)}/>
          {j.redline&&<Badge value={[j.redline==="scope"?"Client scope change":j.redline==="cleared"?"Redline cleared":"Client error · "+j.redline,
            fault(j)?j.redline==="minor"?"watch":j.redline==="major"?"risk":"severe":"quiet"]}/>}
        </div>
        <p>Planned {j.planned} · Due {j.due}{j.submitted?" · Claimed "+j.submitted:""}{j.finished?" · Accepted completion "+j.finished:""}</p>
        {j.evidence&&<p>Employee · {j.evidence}</p>}{j.note&&<p>Decision / instructions · {j.note}</p>}
        <div className="hp-tools">
          {open(j)&&j.person===viewer.id&&<button className="hp-solid" onClick={()=>openForm("claim",j.person,j)}>{j.status==="returned"?"Resubmit":"Claim hours"}</button>}
          {data.review&&j.person!==viewer.id&&pending(j)&&<>
            <button className="hp-solid" onClick={()=>openForm("approve",j.person,j)}><CheckCircle2 size={14}/>Review claim</button>
            <button onClick={()=>openForm("return",j.person,j)}>Return for correction</button></>}
          {data.plan&&open(j)&&(data.admin||j.person!==viewer.id)&&<>
            <button onClick={()=>openForm("revise",j.person,j)}>Revise</button><button onClick={()=>openForm("cancel",j.person,j)}>Cancel work</button></>}
          {data.review&&j.person!==viewer.id&&j.status==="approved"&&<button onClick={()=>openForm("redline",j.person,j)}>Client feedback</button>}
          {data.admin&&j.person!==viewer.id&&j.status==="approved"&&<button onClick={()=>openForm("reopen",j.person,j)}>Reopen</button>}
          <button onClick={()=>openForm("history",j.person,j)}>History</button>
        </div>
      </article>)}
    </Card>}
    {tab==="Settings"&&data.admin&&<Card title="Schedules & delegated access">
      <p>Default 40 h/week. Changes are dated and apply to this module only. Team leads and department heads can view their staffing scope. Planning and review are separate grants. Nobody can review their own work.</p>
      {data.people.map(p=>{
        const grant=data.grants.find(a=>a.person===p.id);
        return <div className="hp-line" key={p.id}><div><b>{p.name}</b><small>{p.department} · {hrs(p.paid)} this period</small></div>
          <span>{grant?[grant.reach,grant.planner?"Planner":"",grant.reviewer?"Reviewer":""].filter(Boolean).join(" · "):"Default access"}</span>
          <button onClick={()=>openForm("capacity",p.id)} disabled={data.firstDay!==firstDay}>Schedule</button>
          {p.id!==viewer.id&&<button onClick={()=>openForm("grant",p.id)}>Permissions</button>}</div>
      })}
    </Card>}
    {dialog&&<Editor dialog={dialog} data={data} today={today} viewer={viewer.id} span={span} scope={scope}
      busy={busy} error={error} close={()=>{show(null);setError("")}} save={execute}/>}
  </div>
}
function Balance({delta}:{delta:number}){
  return <Badge value={delta<0?[hrs(-delta)+" over","risk"]:delta>0?[hrs(delta)+" free","quiet"]:["Full","good"]}/>;
}
function Comparison({main,peer,people,weeks,title}:{main:Score;peer:Score&{label:string;people:number};people:number;weeks:number;title:string}){
  const rows:[string,number|null,number|null,string][]=[
    ["Weekly hours per person",main.earned/people/weeks,peer.earned/peer.people/weeks,"h"],
    ["Approved / scheduled",pct(main.earned,main.paid),pct(peer.earned,peer.paid),"%"],
    ["On time or early",pct(main.timely,main.done),pct(peer.timely,peer.done),"%"],
    ["Passed first check",pct(main.first_pass,main.done),pct(peer.first_pass,peer.done),"%"],
    ["Client error rate",pct(main.errors,main.done),pct(peer.errors,peer.done),"%"]
  ];
  return <Card title="Performance comparison" aside={<small>Aggregate · {peer.people} people</small>}>
    <div className="hp-table"><table><thead><tr><th>Measure</th><th>{title}</th><th>{peer.label}</th><th>Difference</th></tr></thead>
      <tbody>{rows.map(([label,a,b,unit])=><tr key={label}><td>{label}</td><td>{a===null?"—":number(a)+unit}</td>
        <td>{b===null?"—":number(b)+unit}</td><td>{a===null||b===null?"—":(a>b?"+":"")+number(a-b)+(unit==="%"?" pp":" h")}</td></tr>)}</tbody></table></div>
    <p>Percentages use totals across the selected group. Differences are in percentage points (pp). Lower client error rates are better.</p>
  </Card>
}

const titles:Record<Action,string>={assign:"Assign work",intake:"Add incoming job",withdraw:"Withdraw incoming work",revise:"Revise assignment",cancel:"Cancel work",
  claim:"Claim hours",return:"Return for correction",approve:"Approve hours",redline:"Client feedback",reopen:"Reopen approval",capacity:"Update schedule",grant:"Save permissions",history:"Review history"};
function Editor({dialog,data,today,viewer,span,scope,busy,error,close,save}:{
  dialog:Dialog;data:Snapshot;today:string;viewer:string;span:Span;scope:string;busy:boolean;error:string;
  close:()=>void;save:(action:string,input:Args)=>Promise<void>;
}){
  const start=span.from;
  const ref=useRef<HTMLDialogElement>(null);
  const [newId]=useState(()=>crypto.randomUUID());
  const {action,job:j,person,source}=dialog;
  const assigned=source||j;
  const grant=data.grants.find(g=>g.person===person);
  const options=data.people.filter(p=>(data.admin||p.id!==viewer)&&(!source||data.teams.find(t=>t.id===source.team)?.ids?.includes(p.id)));
  const [startDay,setStart]=useState(assigned?.planned||start);
  const [date,setDate]=useState(j?.submitted||today);
  const [rounds,setRounds]=useState((j?.rounds||0)+1);
  const [hours,setHours]=useState(j?.budget??0);
  const [personId,setPerson]=useState(options.some(p=>p.id===person)?person:options[0]?.id);
  const adjustments=action==="approve"&&j&&(date!==j.submitted||rounds!==j.rounds+1||hours!==j.budget);
  const required=Boolean(adjustments)||["withdraw","revise","return","cancel","capacity","redline","reopen"].includes(action);
  const form=action!=="history";
  useEffect(()=>{const dialogBox=ref.current;dialogBox?.showModal();return ()=>dialogBox?.close()},[]);
  function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault();
    const fd=new FormData(e.currentTarget);
    const input:Args={...Object.fromEntries(fd),id:j?.id||(action==="withdraw"?source?.id:newId),person:action==="assign"?personId:person,version:j?.version,source:source?.id};
    if(action==="grant"){input.planner=fd.has("planner");input.reviewer=fd.has("reviewer")}
    void save(action,input);
  }
  return <dialog ref={ref} className="hp-dialog" onCancel={e=>{e.preventDefault();if(!busy)close()}}>
    <header><h2>{titles[action]}</h2><button aria-label="Close" disabled={busy} onClick={close}><X size={16}/></button></header>
    {action!=="assign"&&action!=="intake"&&<strong>{action==="withdraw"?source?.job:data.people.find(p=>p.id===person)?.name}</strong>}
    {j&&<p>{j.job} · {j.milestone} · {hrs(j.budget)} · Due {j.due}</p>}
    {!form?data.history.filter(h=>h.id===j?.id).map(h=><div className="hp-history" key={h.at+h.action}>
      <b>{h.action} · {h.actor}</b><small>{new Date(h.at).toLocaleString()}</small>
      <p>{h.detail.job} · {h.detail.milestone} · {hrs(h.detail.budget)} · Due {h.detail.due}</p>
      <p>{h.detail.finished||h.detail.submitted} · {h.detail.rounds} checks · {hrs(h.detail.credit??0)} approved · {h.detail.redline}</p>
      <p>{h.action==="claim"?h.detail.evidence:h.detail.note}</p></div>):<form onSubmit={submit}>
      {action==="intake"&&<label>Team<select name="team" required defaultValue={scope.startsWith("team:")?scope.slice(5):""}>
        <option value="">Choose team</option>{data.teams.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></label>}
      {action==="assign"&&<label>Assign to<select name="recipient" required value={personId||""} onChange={e=>setPerson(e.target.value)}>
        {!options.length&&<option value="">No eligible employees</option>}
        {options.map(p=><option key={p.id} value={p.id}>{p.name} · {hrs(p.paid-data.jobs.filter(x=>x.person===p.id&&x.status!=="cancelled"&&inside(x.planned,span)).reduce((a,x)=>a+x.budget,0))} left in period</option>)}</select></label>}
      {["assign","intake","revise"].includes(action)&&<>
        {source&&<p>{hrs(source.remaining)} remaining. Give each split a distinct deliverable.</p>}
        <label>Job number<input required name="job" maxLength={60} defaultValue={assigned?.job} readOnly={Boolean(source||j?.source)}/></label>
        <label>Deliverable / milestone<input required name="milestone" maxLength={160} defaultValue={assigned?.milestone}/></label>
        <label>{action==="intake"?"Sold hours":"Assigned hours"}<input type="number" min="0.25" step="0.25" max={action==="intake"?100000:Math.min(168,source?.remaining??168)} required name="budget" defaultValue={j?.budget??(source?Math.min(source.remaining,168):undefined)}/></label>
        <label>Planned work date<input type="date" required name="planned" value={startDay} readOnly={Boolean(source||j?.source)} onChange={e=>setStart(e.target.value)}/></label>
        <label>Deadline<input type="date" required name="due" min={startDay} defaultValue={assigned?.due} readOnly={Boolean(source||j?.source)}/></label>
        <p>Split multiweek work into dated milestones. Each assignment occupies capacity in its planned period.</p>
      </>}
      {action==="claim"&&<><label>Completed on<input type="date" required min={j?.submitted||j?.planned} max={today} defaultValue={today} name="submitted"/></label>
        <p>Your reviewer confirms hours, delivery and engineering checks.</p></>}
      {action==="approve"&&j&&<>
        <label>Confirmed completion<input type="date" required min={j.planned} max={today} name="finished" value={date} onChange={e=>setDate(e.target.value)}/></label>
        <label>Approved hours<input required type="number" min="0" step="0.25" max={j.budget} name="credit" value={hours} onChange={e=>setHours(+e.target.value)}/></label>
        <label>Engineering check rounds<input required type="number" min={j.rounds+1} max="100" step="1" name="rounds" value={rounds} onChange={e=>setRounds(+e.target.value)}/></label>
        {date&&<div className="hp-tools"><Badge value={timing({...j,status:"approved",finished:date},today)}/><Badge value={checks({...j,status:"approved",rounds})}/></div>}
      </>}
      {action==="return"&&<p>This records a failed check. The employee must resubmit before earning hours.</p>}
      {action==="reopen"&&<p>Removes credit until the revised decision is approved. History stays intact.</p>}
      {action==="redline"&&<label>Classification<select required name="redline" defaultValue=""><option value="">Choose a classification</option>
        <option value="scope">Client scope change · no error</option><option value="minor">Minor engineering error</option><option value="major">Major engineering error</option>
        <option value="critical">Critical engineering error</option><option value="cleared">Clear previous classification</option></select></label>}
      {action==="capacity"&&<>
        <label>Change type<select name="single_week"><option value="true">This week only</option><option value="false">Contract from this week onward</option></select></label>
        <label>Effective week starts<input name="starts" type="date" required defaultValue={periodOf(start,"Week",data.firstDay).from}/></label>
        <label>Scheduled paid hours per week<input name="hours" type="number" required min="0" max="168" step="0.25"/></label>
        <p>Use zero for a full week off. Changes recalculate reports from the selected week. Existing schedule entries follow.</p>
        {data.capacity.filter(c=>c.person===person).map(c=><small key={c.starts+String(c.single_week)}>{c.starts} · {hrs(c.hours)} · {c.single_week?"one week":"ongoing"}</small>)}
      </>}
      {action==="grant"&&<>
        <label>Additional access<select name="reach" defaultValue={grant?.reach||"self"}><option value="self">Own records + existing leadership scope</option>
          <option value="team">My teams</option><option value="department">My department</option><option value="company">Whole company</option></select></label>
        <label><input type="checkbox" name="planner" defaultChecked={grant?.planner}/> Plan and assign work</label>
        <label><input type="checkbox" name="reviewer" defaultChecked={grant?.reviewer}/> Review claims and classify errors</label>
        <p>Leadership visibility follows the organization chart. Delegated actions apply throughout the visible scope. Super Admin access is automatic.</p></>}
      {action!=="grant"&&<label>{action==="claim"?"Deliverable link or note":required?"Reason":"Notes"}{!required&&" (optional)"}<textarea name="note" required={required} maxLength={800}/></label>}
      {error&&<p role="alert" className="hp-error">{error}</p>}
      <button type="submit" className="hp-solid" disabled={busy||action==="assign"&&!options.length}>{busy?"Saving…":titles[action]}</button>
    </form>}
  </dialog>
}
