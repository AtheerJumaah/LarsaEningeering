import { allMeasures, categoriesOf, validateMeasure, type Indicator, type Category, days, inside, loadByWeek, summary, type Capacity, type Draft, type Intake, type Job, type Snapshot, type Span, type WeekLock } from "./performanceHours";

export type Practice = {
  coreIndicators?:Indicator[]; indicators:Indicator[]; jobs: Job[]; drafts: Draft[]; history: Snapshot["history"]; intake: Intake[];
  withdrawn: string[]; capacity: Capacity[]; locks: WeekLock[];
};
export const emptyPractice=():Practice=>({indicators:[],jobs:[],drafts:[],history:[],intake:[],withdrawn:[],capacity:[],locks:[]});
type Input=Record<string,unknown>;

export function practiceBoard(base:Snapshot, changes:Practice, span:Span, actor:string, engineer:boolean):Snapshot {
  const changed=new Set(changes.jobs.map(j=>j.id));
  // Populate only fictional, pre-authored approvals. Reviews entered during
  // practice keep the exact choices made by the reviewer, including Unrated.
  const examples=base.jobs.filter(j=>!changed.has(j.id)).map(job=>{
    if(job.status!=="approved"||!changes.indicators.length)return job;
    const ratings={...job.ratings};
    for(const m of changes.indicators){
      if(!m.active||ratings[m.id])continue;
      const options=categoriesOf(m);
      let seed=0;
      for(const char of job.id+m.id)seed=(seed*31+char.charCodeAt(0))>>>0;
      ratings[m.id]=options[seed%options.length].id;
    }
    return {...job,ratings};
  });
  const jobs=[...changes.jobs,...examples].filter(j=>
    [j.planned,j.submitted,j.finished].some(d=>inside(d,span))||
    (["claimed","assigned","returned"].includes(j.status)&&j.planned<=span.to));
  const capacity=[...changes.capacity,...base.capacity];
  const people=base.people.map(p=>({...p,paid:loadByWeek([p],[],[],capacity,span,base.firstDay).reduce((n,w)=>n+w.capacity,0)}));
  const groups=base.groups.map(g=>{
    const members=people.filter(p=>g.ids?.includes(p.id));
    const {paid,earned,done,timely,first_pass,errors}=summary(members,jobs,[],span);
    return {...g,paid,earned,done,timely,first_pass,errors,ids:members.filter(p=>!engineer||p.id===actor).map(p=>p.id)};
  });
  const intake=[...changes.intake,...base.intake].filter(i=>inside(i.planned,span)&&!changes.withdrawn.includes(i.id)).map(i=>({
    ...i, remaining:i.budget-jobs.filter(j=>j.source===i.id&&j.status!=="cancelled").reduce((n,j)=>n+j.budget,0)
  }));
  const visible=jobs.filter(j=>!engineer||j.person===actor);
  const keys=new Set(visible.map(j=>j.id));
  return {...base, indicators:changes.indicators,coreIndicators:changes.coreIndicators,people:people.filter(p=>!engineer||p.id===actor),jobs:visible,groups,
    teams:engineer?[]:base.teams,capacity:capacity.filter(c=>!engineer||c.person===actor),
    history:[...base.history,...changes.history].filter(h=>keys.has(h.id)||((!engineer||h.detail.person===actor)&&inside(h.at.slice(0,10),span))),
    review:!engineer,plan:!engineer,claim:true,admin:!engineer,locks:changes.locks,
    intake:engineer?[]:intake,drafts:changes.drafts.filter(d=>d.person===actor)};
}

// The preview has no transport or persistent storage. All changes return a
// new in-memory overlay so the same edits appear across dates and roles.
export function practiceAction(prev:Practice, board:Snapshot, actor:string, action:string, input:Input, today:string):Practice {
  const next={...prev};
  const v=(key:string)=>String(input[key]??"").trim();
  const n=(key:string)=>Number(input[key]);
  const fail=(message:string):never=>{throw Error(message)};
  const now=today+"T"+new Date().toISOString().slice(11,23)+"+03:00";
  const id=v("id"),person=v("person");
  const name=board.people.find(p=>p.id===actor)?.name??"Reviewer";
  const job=board.jobs.find(j=>j.id===id);
  const record=(j:Job,op=action)=>{
    next.jobs=[j,...next.jobs.filter(x=>x.id!==j.id)];
    next.history=[...next.history,{id:j.id,at:now,action:op,actor:name,detail:j}];
  };
  const meta={work_type:v("work_type")||job?.work_type,discipline:v("discipline")||job?.discipline,client_code:v("client_code")||job?.client_code};
  const openJob:Job={...meta,id,person,job:v("job"),milestone:v("milestone"),budget:n("budget"),planned:v("planned"),due:v("due"),
    status:"assigned",source:v("source")||null,credit:null,rounds:0,redline:null,version:1,evidence:null,note:v("note"),submitted:null,finished:null};
  if(["draft","discard","claim","entry"].includes(action)){
    if(!board.claim)return fail("Claim access required.");
    next.drafts=next.drafts.filter(d=>d.id!==v("draft_id")||d.person!==actor);
    if(action==="discard")return next;
    if(action==="draft"){
      if(!v("job"))return fail("Enter a job number first.");
      next.drafts=[{id:v("draft_id")||v("draftKey"),person:actor,updated_at:now,
        body:Object.fromEntries(Object.keys(input).map(k=>[k,v(k)]))},...next.drafts];
      return next;
    }
    if(v("submitted")>today||v("submitted")<(job?.planned||v("planned")))return fail("Check the completion date.");
    if(board.locks?.some(w=>days(w.starts,v("submitted"))>=0&&days(w.starts,v("submitted"))<7)&&!v("late_reason"))
      return fail("Explain the entry for this closed week.");
    const report={...meta,submitted:v("submitted"),evidence:v("note"),late_reason:v("late_reason"),spent:n("spent")||null,status:"claimed" as const};
    if(action==="entry"){
      if(board.jobs.some(j=>j.person===actor&&j.status!=="cancelled"&&j.job===openJob.job&&j.milestone===openJob.milestone&&j.planned===openJob.planned))
        return fail("That milestone already exists. Choose it under My assignments.");
      record({...openJob,...report,person:actor,note:null,employee_entry:true});
    }else{
      if(!job||job.person!==actor||!["assigned","returned"].includes(job.status))return fail("Select your own open work.");
      const amount=n("requested")||job.budget;
      if(amount>job.budget||amount<=0)return fail("Check the requested hours.");
      if(amount<job.budget){
        if(job.rounds||job.employee_entry)return fail("Resubmit the full corrected milestone.");
        record({...job,id:crypto.randomUUID(),budget:job.budget-amount,milestone:job.milestone+" · Remaining",version:1},"split");
      }
      record({...job,...report,budget:amount,version:job.version+1});
    }
    return next;
  }
  if(["add_indicator","set_indicator","edit_indicator"].includes(action)){
    if(!board.admin)return fail("Only the owner can manage indicators.");
    const items=allMeasures(prev),current=items.find(m=>m.id===id);
    const label=v("name").replace(/\s+/g," ");
    if(action==="add_indicator"){
      const added={id,name:label,active:true,revision:1};
      const issue=validateMeasure(added,items);
      if(issue||current)return fail(issue||"Indicator already exists.");
      next.indicators=[...prev.indicators,added];
      return next;
    }
    if(!current)return fail("Indicator unavailable.");
    if(input.revision!==undefined&&n("revision")!==(current.revision??1))return fail("Refresh the indicator settings.");
    let updated={...current,revision:(current.revision??1)+1};
    const manual=prev.indicators.some(i=>i.id===id);
    if(action==="set_indicator"){
      updated.active=input.active===true;
      if(!updated.active&&!items.some(m=>m.id!==id&&m.active))return fail("Keep at least one indicator active.");
    }else{
      const categories=input.categories as Category[];
      updated={...updated,name:label,categories};
      const issue=validateMeasure(updated,items);
      if(issue)return fail(issue);
      if(manual)updated.retired=[...(current.retired||[]),...categoriesOf(current).filter(c=>!categories.some(a=>a.id===c.id))];
    }
    const replace=(m:Indicator)=>m.id===id?updated:m;
    if(manual)next.indicators=prev.indicators.map(replace);
    else next.coreIndicators=items.filter(m=>!prev.indicators.some(i=>i.id===m.id)).map(replace);
    return next;
  }
  if(["approve","return","reopen","redline","rate"].includes(action)){
    if(!job||job.person===actor||!board.review)return fail("An independent reviewer is required.");
    const ratings={...job.ratings};
    for(const [key,tone] of Object.entries((input.ratings||{}) as Record<string,string>)){
      if(!prev.indicators.some(i=>i.active&&i.id===key&&(!tone||categoriesOf(i).some(c=>c.id===tone))))return fail("Choose a valid rating.");
      if(tone)ratings[key]=tone;else delete ratings[key];
    }
    const edit={...job,note:v("note"),version:job.version+1};
    if(action==="rate"){
      if(job.status!=="approved"||!v("note")||JSON.stringify(ratings)===JSON.stringify(job.ratings||{}))
        return fail("Change a rating on approved work and give a reason.");
      record({...edit,ratings});
      next.jobs[0]={...next.jobs[0],note:job.note};
    }
    if(action==="approve")record({...edit,ratings,finished:v("finished"),due:v("confirmed_due")||job.due,status:"approved",credit:n("credit"),rounds:n("rounds")});
    if(action==="return")record({...edit,rounds:job.rounds+1,status:"returned"});
    if(action==="redline")record({...edit,redline:v("redline") as Job["redline"]});
    if(action==="reopen")record({...edit,credit:null,finished:null,status:"claimed",rounds:Math.max(0,job.rounds-1)});
    return next;
  }
  if(!board.plan)return fail("Planning access required.");
  if(action==="distribute"){
    const parts=input.parts as Input[];
    let overlay=prev;
    const remaining=board.intake.find(i=>i.id===v("source"))?.remaining??0;
    if(parts.reduce((sum,p)=>sum+Number(p.budget),0)>remaining)return fail("The split exceeds the remaining hours.");
    for(const part of parts)overlay=practiceAction(overlay,board,actor,"assign",{...input,...part},today);
    return overlay;
  }
  if(action==="assign"){
    if([...board.jobs,...next.jobs].some(j=>j.person===person&&j.job===openJob.job&&j.status!=="cancelled"&&j.milestone===openJob.milestone&&j.planned===openJob.planned))
      return fail("Use a distinct milestone for each allocation.");
    record(openJob);
  }else if(action==="intake"){
    next.intake=[...prev.intake,{...openJob,team:v("team"),remaining:openJob.budget}];
  }else if(action==="withdraw")next.withdrawn=[...prev.withdrawn,id];
  else if(action==="capacity"){
    const single_week=v("single_week")==="true",starts=v("starts");
    if(new Date(starts).getUTCDay()!==board.firstDay)return fail("Choose the first day of a reporting week.");
    next.capacity=[{person,starts,hours:n("hours"),single_week},...prev.capacity.filter(c=>c.person!==person||c.starts!==starts||c.single_week!==single_week)];
  }else if(action==="open_week"||action==="close_week"){
    next.locks=prev.locks.filter(w=>w.starts!==v("starts"));
    if(action==="close_week")next.locks.push({starts:v("starts"),reason:v("note")});
  }else if(job&&action==="revise")record({...job,...meta,job:openJob.job,milestone:openJob.milestone,planned:openJob.planned,
    due:openJob.due,note:v("note"),budget:openJob.budget,version:job.version+1});
  else if(job&&action==="cancel")record({...job,status:"cancelled",note:v("note"),version:job.version+1});
  else return fail("Unsupported preview action.");
  return next;
}
