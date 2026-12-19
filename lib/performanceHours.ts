export type Period = "Week" | "Month" | "Quarter" | "Year" | "Custom";
export type Span = { from: string; to: string };
export type Rating="good"|"info"|"watch"|"risk";
export type Category={id:string;label:string;color:string;until?:number;codes?:string[]};
export type Indicator={id:string;name:string;active:boolean;categories?:Category[];retired?:Category[];revision?:number};
export const colors={good:"#8CDEB6",info:"#9FC7FC",watch:"#FFDB70",risk:"#FF9292",quiet:"#E6EAF0"};
export const ratingNames:Record<Rating,string>={good:"Good",info:"Standard",watch:"Needs attention",risk:"Poor"};
export const feedbackCodes:Record<string,string>={none:"No error",scope:"Scope change",minor:"Minor error",major:"Major error",critical:"Critical error",cleared:"Cleared"};
export const manualCategories=Object.entries(ratingNames).map(([id,label])=>({id,label,color:colors[id as Rating]}));
export const coreMeasures:Indicator[]=[
  {id:"delivery",name:"Delivery time",active:true,categories:[
    {id:"early",label:"Early",color:colors.good,until:-1},
    {id:"ontime",label:"On time",color:colors.good,until:0},
    {id:"late",label:"1d late",color:colors.watch,until:1},
    {id:"verylate",label:"2d late",color:colors.risk,until:2},
    {id:"delayed",label:"3d+ late",color:colors.risk}]},
  {id:"quality",name:"Work quality",active:true,categories:[
    {id:"first",label:"First pass",color:colors.good,until:1},
    {id:"second",label:"Round 2",color:colors.info,until:2},
    {id:"third",label:"Round 3",color:colors.watch,until:3},
    {id:"fourth",label:"Round 4",color:colors.risk,until:4},
    {id:"many",label:"5+ rounds",color:colors.risk}]},
  {id:"client",name:"Client feedback",active:true,categories:[
    {id:"none",label:"No error",color:colors.good,codes:["none"]},
    {id:"scope",label:"Scope change",color:colors.info,codes:["scope"]},
    {id:"minor",label:"Minor",color:colors.watch,codes:["minor"]},
    {id:"major",label:"Major",color:colors.risk,codes:["major"]},
    {id:"critical",label:"Critical",color:colors.risk,codes:["critical"]},
    {id:"cleared",label:"Cleared",color:colors.good,codes:["cleared"]}]}
];
export type Job = {
  ratings?:Record<string,string>;
  work_type?:string|null; client_code?:string|null; discipline?:string|null; spent?:number|null;
  employee_entry?:boolean; late_reason?:string|null;
  source?:string|null; id:string; version:number; person:string; job:string; milestone:string; budget:number;
  planned:string; due:string; status:"assigned"|"claimed"|"approved"|"returned"|"cancelled";
  submitted:string|null; finished:string|null; credit:number|null; rounds:number;
  note:string|null; evidence:string|null; redline:"minor"|"major"|"critical"|"scope"|"cleared"|null;
};
export type Person = { id:string; name:string; department?:string; paid:number;
  leaveHours?:number; leaveFallback?:boolean; availableOn?:(date:string)=>number };
export type Session = {uid:string; date:string; presenceHours:number; hours:number; breakHours:number; stale?:boolean; unclosed?:boolean; long?:boolean; ongoing?:boolean};
export type Score = {paid:number;earned:number;done:number;timely:number;first_pass:number;errors:number};
export type Group = Score & {code:string; label:string; people:number; ids:string[]|null};
export type Grant = {person:string;reach:string;reviewer:boolean;planner:boolean};
export type Capacity = {person:string;starts:string;hours:number;single_week:boolean};
export type Intake=Pick<Job,"id"|"job"|"milestone"|"planned"|"due"|"budget"> & {team:string;remaining:number};
export type Draft = {id:string;person:string;body:Record<string,string>;updated_at:string};
export type WeekLock = {starts:string;reason:string};
export type Snapshot = {
  indicators?:Indicator[]; coreIndicators?:Indicator[];
  drafts?:Draft[];locks?:WeekLock[];
  annual?: (Omit<Score,"paid">&{person:string;yr:number})[];
  teams:{id:string;name:string;ids:string[]|null;department:string|null}[];intake:Intake[];
  admin:boolean;plan:boolean;review:boolean;claim?:boolean;firstDay:number;people:Person[];jobs:Job[];groups:Group[];
  history:{id:string;at:string;action:string;actor:string;detail:Job}[];grants:Grant[];capacity:Capacity[];
};
const day = 86400000;
export const offset = (d:string,n:number)=>new Date(Date.parse(d)+day*n).toISOString().slice(0,10);
export const days = (a:string,b:string)=>(Date.parse(b)-Date.parse(a))/day;
export const inside = (d:string|null,span:Span)=>Boolean(d && d>=span.from && d<=span.to);
export function periodOf(d:string,mode:Period,first:number):Span {
  if(mode==="Week"){
    const from=offset(d,-((new Date(d).getUTCDay()-first+7)%7));
    return {from,to:offset(from,6)};
  }
  const months=mode==="Year"?12:mode==="Quarter"?3:1;
  const start=new Date(d);
  start.setUTCMonth(Math.floor(start.getUTCMonth()/months)*months,1);
  const from=start.toISOString().slice(0,10);
  start.setUTCMonth(start.getUTCMonth()+months,0);
  return {from,to:start.toISOString().slice(0,10)};
}
export function timing(job:Job,today:string){
  const due=job.due;
  if(job.status==="cancelled") return ["Cancelled","quiet"];
  if(!job.finished){
    if(job.status==="claimed") return ["In review","quiet"];
    return due<today ? [days(due,today)+"d overdue",days(due,today)===1?"watch":"risk"] : ["Due "+due,"quiet"];
  }
  const n=days(due,job.finished);
  return n<0 ? [-n+"d early","good"] : n===0 ? ["On time","good"] : [n+"d late",n===1?"watch":"risk"];
}
export function checks(j:Job){
  if(!j.rounds) return ["Unchecked","quiet"];
  if(j.status!=="approved") return [j.rounds+" returned",j.rounds===1?"watch":"risk"];
  return [j.rounds===1?"First pass":"Round "+j.rounds,["quiet","good","info","watch"][j.rounds]||"risk"];
}
export const fault=(j:Job)=>["minor","major","critical"].includes(j.redline||"");
export const pct=(a:number,b:number)=>b>0?100*a/b:null;
export function summary(people:Person[],jobs:Job[],sessions:Session[],span:Span){
  const who=new Set(people.map(p=>p.id));
  const selected=jobs.filter(j=>who.has(j.person)&&j.status!=="cancelled");
  const approved=selected.filter(j=>j.status==="approved"&&inside(j.finished,span));
  const claimed=selected.filter(j=>j.status==="claimed"&&inside(j.submitted,span));
  const allocated=selected.filter(j=>(!j.employee_entry||j.status==="approved")&&inside(j.planned,span));
  const logs=sessions.filter(s=>who.has(s.uid)&&inside(s.date,span));
  const paid=people.reduce((a,p)=>a+p.paid,0);
  const assigned=allocated.reduce((a,j)=>a+j.budget,0);
  const earned=approved.reduce((a,j)=>a+(j.credit??0),0);
  const net=logs.reduce((a,s)=>a+s.hours,0);
  const presence=logs.reduce((a,s)=>a+s.presenceHours,0);
  const weeks=(days(span.from,span.to)+1)/7;
  const spent=selected.filter(j=>inside(j.submitted,span)).reduce((n,j)=>n+(j.spent??0),0);
  return {paid,assigned,earned,net,presence,spent,delta:paid-assigned,done:approved.length,
    breaks:logs.reduce((a,s)=>a+s.breakHours,0), flagged:logs.filter(s=>s.unclosed||s.stale||s.long).length,
    live:logs.filter(s=>s.ongoing).length, weeks, weekly:earned/weeks,
    pending:claimed.reduce((a,j)=>a+j.budget,0), timely:approved.filter(j=>j.finished!<=j.due).length,
    first_pass:approved.filter(j=>j.rounds===1).length, errors:approved.filter(fault).length,
    repeats:approved.filter(j=>j.rounds>=3).length, rounds:approved.reduce((a,j)=>a+j.rounds,0),
    severe:approved.filter(j=>j.redline==="major"||j.redline==="critical").length,
    lateDays:approved.reduce((a,j)=>a+Math.max(0,days(j.due,j.finished!)),0)};
}
export function trend(people:Person[],jobs:Job[],sessions:Session[],span:Span,firstDay:number){
  const count=days(span.from,span.to)+1;
  const result=[];
  for(let at=span.from;at<=span.to;){
    const end=count<=14?at:periodOf(at,count<=93?"Week":"Month",firstDay).to;
    const to=end>span.to?span.to:end;
    const s=summary(people,jobs,sessions,{from:at,to});
    result.push({from:at,to,earned:s.earned,assigned:s.assigned,net:s.net});
    at=offset(to,1);
  }
  return result;
}

export function staffing(people:Person[], jobs:Job[], intake:Intake[],span:Span){
  const rows=people.map(p=>summary([p],jobs,[],span));
  const capacity=rows.reduce((a,p)=>a+p.paid,0);
  const booked=rows.reduce((a,p)=>a+p.assigned,0);
  const free=rows.reduce((a,p)=>a+Math.max(0,p.delta),0);
  const excess=rows.reduce((a,p)=>a+Math.max(0,-p.delta),0);
  const waiting=intake.filter(i=>inside(i.planned,span)).reduce((a,i)=>a+i.remaining,0);
  const demand=booked+waiting;
  const gap=capacity-demand;
  const rebalance=Math.min(free,excess);
  const fte=gap/(40*((days(span.from,span.to)+1)/7));
  return {capacity,booked,waiting,demand,gap,free,excess,rebalance,fte,
    full:rows.filter(p=>p.paid>0&&p.delta<=0).length,active:rows.filter(p=>p.paid>0).length};
}
export function loadByWeek(people:Person[], jobs:Job[],intake:Intake[],caps:Capacity[],span:Span,first:number){
  const result=[];
  const rates=new Map(people.map(p=>[p.id,caps.filter(c=>c.person===p.id)
    .sort((a,b)=>Number(b.single_week)-Number(a.single_week)||b.starts.localeCompare(a.starts))]));
  for(let from=span.from;from<=span.to;){
    const to=[periodOf(from,"Week",first).to,span.to].sort()[0];
    const roster=people.map(p=>{
      let paid=0;
      for(let d=from;d<=to;d=offset(d,1)){
        if(p.availableOn){paid+=7*p.availableOn(d);continue}
        paid+=rates.get(p.id)?.find(c=>c.starts<=d&&(!c.single_week||days(c.starts,d)<7))?.hours??40;
      }
      return {...p,paid:paid/7};
    });
    result.push({from,to,...staffing(roster,jobs,intake,{from,to})});
    from=offset(to,1);
  }
  return result;
}

export function indicatorValue(j:Job,key:string,today:string):string[]{
  if(j.status==="cancelled")return ["Cancelled","quiet"];
  if(key==="delivery")return timing(j,today);
  if(key==="quality")return checks(j);
  if(j.status!=="approved")return ["Pending","quiet"];
  if(key==="client")return j.redline==="scope"?["Scope change","info"]:j.redline==="minor"?["Minor","watch"]:
    j.redline==="major"?["Major","risk"]:j.redline==="critical"?["Critical","risk"]:
    j.redline==="cleared"?["Cleared","good"]:["No error","good"];
  const tone=j.ratings?.[key];
  return tone&&Object.hasOwn(ratingNames,tone)?[ratingNames[tone as Rating],tone]:["Unrated","quiet"];
}

export function hoursShortcuts(today:string,firstDay:number){
  const week=periodOf(today,"Week",firstDay),month=periodOf(today,"Month",firstDay);
  return [
    ...Array.from({length:13},(_,i)=>({label:i===0?"This week":i===1?"Previous week":i+" weeks ago",mode:"Week" as const,anchor:offset(week.from,-7*i)})),
    ...Array.from({length:13},(_,i)=>({label:i===0?"This month":i===1?"Previous month":i+" months ago",mode:"Month" as const,anchor:new Date(Date.UTC(+month.from.slice(0,4),+month.from.slice(5,7)-1-i,1)).toISOString().slice(0,10)}))
  ];
}

export const categoriesOf=(m:Indicator):Category[]=>m.categories??coreMeasures.find(c=>c.id===m.id)?.categories??manualCategories;
export const allMeasures=(data:Pick<Snapshot,"indicators"|"coreIndicators">)=>
  [...(data.coreIndicators??coreMeasures),...(data.indicators??[])];
export const activeMeasures=(data:Pick<Snapshot,"indicators"|"coreIndicators">)=>allMeasures(data).filter(m=>m.active);
export const numericMeasure=(id:string)=>id==="delivery"||id==="quality";

export function validateMeasure(m:Indicator,others:Indicator[]){
  const name=m.name.trim().replace(/\s+/g," ");
  if(!name||name.length>40||others.some(o=>o.id!==m.id&&o.name.toLowerCase()===name.toLowerCase()))
    return "Choose a distinct indicator name of up to 40 characters.";
  const list=categoriesOf(m),labels=new Set<string>(),ids=new Set<string>();
  if(!list.length||list.length>50)return "Choose between 1 and 50 categories.";
  let previous=m.id==="quality"?0:-3651;
  for(const [i,c] of list.entries()){
    const label=c.label.trim().replace(/\s+/g," ").toLowerCase();
    if(!label||label.length>40||labels.has(label))return "Give every category a different label of up to 40 characters.";
    if(!/^[a-z0-9-]{1,64}$/.test(c.id)||ids.has(c.id)||m.retired?.some(r=>r.id===c.id))return "Invalid category identifier.";
    if(!/^#[\da-f]{6}$/i.test(c.color))return "Choose a valid color for each category.";
    ids.add(c.id);labels.add(label);
    if(numericMeasure(m.id)&&i<list.length-1){
      const end=Number(c.until);
      if(!Number.isInteger(c.until)||end<=previous||end>(m.id==="quality"?99:3650))return "Use increasing whole numbers for the upper limits. The final category includes all higher values.";
      previous=end;
    }
  }
  if(m.id==="client"&&(list.some(c=>!c.codes?.length)||list.flatMap(c=>c.codes||[]).sort().join(",")!==Object.keys(feedbackCodes).sort().join(",")))
    return "Assign each feedback outcome once and give every category at least one outcome.";
  return "";
}

export function measureResult(job:Job,m:Indicator,today:string):Category{
  const quiet=(label:string):Category=>({id:"_open",label,color:colors.quiet});
  if(job.status==="cancelled")return quiet("Cancelled");
  const list=categoriesOf(m);
  if(numericMeasure(m.id)){
    const delivery=m.id==="delivery";
    if(delivery&&!job.finished){
      if(job.status==="claimed"||job.due>=today)return quiet(timing(job,today)[0]);
      const late=days(job.due,today);
      return {...list.find(c=>c.until===undefined||late<=c.until)!,label:late+"d overdue"};
    }
    if(!delivery&&(!job.rounds||job.status!=="approved"))return quiet(checks(job)[0]);
    const n=delivery?days(job.due,job.finished!):job.rounds;
    return list.find(c=>c.until===undefined||n<=c.until)??quiet("Unrated");
  }
  if(job.status!=="approved")return quiet("Pending");
  if(m.id==="client")return list.find(c=>c.codes?.includes(job.redline||"none"))??quiet("Unrated");
  const key=job.ratings?.[m.id];
  const found=list.find(c=>c.id===key);
  if(found)return found;
  const old=m.retired?.find(c=>c.id===key);
  return old?{...old,label:old.label+" (retired)"}:quiet("Unrated");
}

// Pick contrasting text for arbitrary owner-defined swatches, including in dark mode.
export function swatch(color:string){
  const linear=(i:number)=>{const v=parseInt(color.slice(i,i+2),16)/255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4};
  return {backgroundColor:color,color:linear(1)*.2126+linear(3)*.7152+linear(5)*.0722>.179?"#000000":"#ffffff"};
}
