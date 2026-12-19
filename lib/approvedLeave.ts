import type { Capacity, Snapshot, Span } from "./performanceHours";

export type PayTreatment = "Paid" | "Unpaid" | "Review";
type Shift = {start?:string; end?:string; code?:string; name?:string};
type Interval = [number,number];
type Leave = Span & { uid:string; pay:PayTreatment; time:Interval; id:string };
type Week = Record<string,Shift[]>;
const weekday = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
const dayMs = 86400000;
const validDay = (s:unknown):s is string => typeof s==="string" && /^\d{4}-\d\d-\d\d$/.test(s)
  && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,10)===s;
export const plusDays = (s:string,n:number) => new Date(Date.parse(s)+n*dayMs).toISOString().slice(0,10);
export function startOfRosterWeek(s:string,first=6){
  return plusDays(s,-((new Date(s).getUTCDay()+7-first)%7));
}
function minute(s:unknown) {
  if(s==="24:00")return 1440;
  if(typeof s!=="string" || !/^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(s))return -1;
  const [h,m]=s.split(":").map(Number);
  return h*60+m;
}
function clock(n:number){return String(Math.floor(n/60)).padStart(2,"0")+":"+String(n%60).padStart(2,"0")}
export function treatment(r:{requestType?:string;leavePay?:string;paid?:boolean}):PayTreatment {
  if(r.requestType==="Unpaid" || r.leavePay==="Unpaid" || r.paid===false)return "Unpaid";
  if(r.leavePay==="Paid" || r.paid===true || r.requestType==="Paid")return "Paid";
  return "Review";
}

// Legacy records use startDate/endDate and from/to times. Newer requests
// use calendar dates in from/to. Never interpret a malformed time as a day off.
export function leaveRange(r:Record<string,unknown>):(Span & {time:Interval})|null {
  const from=r.startDate || (validDay(r.from)?r.from:r.date);
  const to=r.endDate || (validDay(r.to)?r.to:undefined) || from;
  if(!validDay(from)||!validDay(to)||from>to||to>"9998-12-31")return null;
  const start=r.startTime || (!validDay(r.from) && r.from);
  const end=r.endTime || (!validDay(r.to) && r.to);
  if(r.requestType==="Hours" || start || end){
    const a=minute(start),b=minute(end);
    if(a<0||b<=a)return null;
    return {from,to,time:[a,b]};
  }
  return {from,to,time:[0,1440]};
}
export function leavePeriodLabel(r:Record<string,unknown>){
  const span=leaveRange(r);
  if(!span)return "Check leave dates";
  return span.from+(span.to===span.from?"":" – "+span.to)
    +(span.time[1]-span.time[0]===1440?"":" · "+span.time.map(clock).join("–"));
}
const length=(ranges:Interval[])=>ranges.reduce((n,[a,b])=>n+b-a,0);
function union(ranges:Interval[]){
  const result:Interval[]=[];
  for(const [a,b] of ranges.slice().sort((x,y)=>x[0]-y[0])){
    const last=result[result.length-1];
    if(last && a<=last[1])last[1]=Math.max(last[1],b);
    else if(b>a)result.push([a,b]);
  }
  return result;
}
function remaining([a,b]:Interval,blocked:Interval[]){
  const parts:Interval[]=[];
  for(const [x,y] of blocked){
    if(a>=b||x>=b)break;
    if(a<x)parts.push([a,x]);
    a=Math.max(a,y);
  }
  if(a<b)parts.push([a,b]);
  return parts;
}
function shiftTime(s:Shift):Interval|null {
  const a=minute(s?.start),b=minute(s?.end);
  return a>=0&&b>a&&!["OFF","STB"].includes(String(s?.code).toUpperCase())?[a,b]:null;
}
export type LeaveDay = {
  date:string; full:boolean; label:string; pay:PayTreatment; fallback:boolean;
  planned:number; away:number; blocked:Interval[]; ids:string[];
};
export function availableShifts<T extends Shift>(entries:T[],leave?:LeaveDay){
  if(!leave)return entries;
  if(leave.full)return [];
  return entries.flatMap(s=>{
    const range=shiftTime(s);
    return range?remaining(range,leave.blocked).map(([a,b])=>({...s,start:clock(a),end:clock(b)})):[s];
  });
}

// Derive from the latest approval snapshot on every change. No second
// leave ledger, schedule rewrite, payroll posting or clock event is created.
export function leaveCalendar(store:Record<string,unknown>|null){
  const byPerson=new Map<string,Leave[]>();
  const seen=new Set<string>();
  const approvals=Array.isArray(store?.approvals)?store.approvals:[];
  const inactive = (r:Record<string,unknown>)=>r.status!=="Approved" || r.cancelledAt || r.canceledAt || r.reversedAt || r.deletedAt || r.voidedAt;
  // A conflicting copy of the same request must never resurrect cancelled leave.
  const excluded = new Set(approvals.filter(r=>r?.type==="Leave"&&r.id&&inactive(r)).map(r=>String(r.id)));
  for(const r of approvals){
    if(!r || r.type!=="Leave" || !r.uid)continue;
    const id=String(r.id||"");
    if(id&&seen.has(id))continue;
    if(id)seen.add(id);
    if(inactive(r) || excluded.has(id))continue;
    const range=leaveRange(r);
    if(!range)continue;
    const rows=byPerson.get(r.uid)??[];
    rows.push({...range,uid:r.uid,pay:treatment(r),id});
    byPerson.set(r.uid,rows);
  }
  const schedules=(store?.schedule??{}) as Record<string,Week>;
  function plan(uid:string,date:string){
    const week=schedules[uid]??{};
    const rows=weekday.map(day=>Array.isArray(week[day])?week[day]:[]);
    const index=new Date(date).getUTCDay();
    const fallback=!rows.some(day=>day.length);
    const shifts=union(rows[index].map(shiftTime).filter((x):x is Interval=>!!x));
    // A unit of weight for each default office day. No invented shift times.
    const weight=fallback?Number(index!==5):length(shifts);
    return {shifts,weight,fallback};
  }
  function day(uid:string,date:string):LeaveDay|undefined{
    const matches=byPerson.get(uid)?.filter(r=>r.from<=date&&date<=r.to);
    if(!matches?.length)return;
    const blocked=union(matches.map(r=>r.time));
    const {shifts,weight,fallback}=plan(uid,date);
    const planned=length(shifts);
    const away=fallback?(weight?length(blocked):0):planned-length(shifts.flatMap(s=>remaining(s,blocked)));
    const full=length(blocked)===1440 || (planned>0 && away===planned);
    const label=length(blocked)===1440?"Approved leave":"Leave "+blocked.map(([a,b])=>clock(a)+"–"+clock(b)).join(", ");
    // Conflicting classifications go to payroll for review, never two deductions.
    const pay=matches.every(m=>m.pay===matches[0].pay)?matches[0].pay:"Review";
    return {date,full,label,pay,fallback,planned,away,blocked,ids:matches.map(m=>m.id).filter(Boolean)};
  }
  function range(uid:string,{from,to}:Span){
    if(!validDay(from)||!validDay(to)||to<from||Date.parse(to)-Date.parse(from)>3660*dayMs)return [];
    const dates=new Set<string>();
    for(const row of byPerson.get(uid)??[]){
      const end=row.to<to?row.to:to;
      for(let d=row.from>from?row.from:from;d<=end;d=plusDays(d,1))dates.add(d);
    }
    return Array.from(dates).sort().map(d=>day(uid,d)!);
  }
  return {day,plan,range,has:(uid:string)=>byPerson.has(uid),ids:()=>Array.from(byPerson.keys())};
}
export type LeaveCalendar=ReturnType<typeof leaveCalendar>;

// Rates are defined per week. Keep the original one-seventh calculation
// outside weeks affected by approved leave. In an affected week distribute
// the target over workdays, then exclude only the approved time on each day.
function capacityReader(calendar:LeaveCalendar,uid:string,rates:Capacity[],first:number){
  const ordered=rates.filter(r=>r.person===uid).sort((a,b)=>b.starts.localeCompare(a.starts));
  const weeks=new Map<string,Map<string,{base:number;available:number;fallback:boolean}>>();
  return (date:string)=>{
    const start=startOfRosterWeek(date,first);
    if(!weeks.has(start)){
      const days=Array.from({length:7},(_,i)=>{
        const d=plusDays(start,i);
        const rate=ordered.find(r=>!r.single_week&&r.starts<=d)?.hours??40;
        const override=ordered.find(r=>r.single_week&&r.starts<=d&&d<=plusDays(r.starts,6))?.hours;
        const {weight}=calendar.plan(uid,d);
        return {d,rate,override,weight,leave:calendar.day(uid,d)};
      });
      const affected=days.some(x=>x.leave?.away);
      const weight=days.reduce((n,x)=>n+x.weight,0);
      const baseTotal=days.reduce((n,x)=>n+(x.override??x.rate)/7,0);
      const regular=days.reduce((n,x)=>n+x.rate/7,0);
      const capacity=Math.max(baseTotal,regular);
      const parts=days.map(({d,weight:w,leave,rate,override})=>{
        const base=affected&&weight?baseTotal*w/weight:(override??rate)/7;
        const share=weight?capacity*w/weight:0;
        const reduction=leave?.away?leave.full?share:leave.fallback?
          Math.min(share,leave.away/60):share*leave.away/leave.planned:0;
        return {d,base,free:Math.max(0,share-reduction),fallback:!!leave?.fallback&&!!leave.away};
      });
      // A manually lowered week can already include the absence. Treat it
      // as a ceiling, so one leave day never subtracts the same hours twice.
      const left=parts.reduce((n,p)=>n+p.free,0);
      const scale=left>0?Math.min(1,baseTotal/left):0;
      weeks.set(start,new Map(parts.map(p=>[p.d,{base:p.base,available:affected?p.free*scale:p.base,fallback:p.fallback}])));
    }
    return weeks.get(start)!.get(date)!;
  };
}
export function applyApprovedLeave(snapshot:Snapshot,calendar:LeaveCalendar,span:Span):Snapshot {
  if(!validDay(span.from)||!validDay(span.to)||span.to<span.from||span.to>"9998-12-31"||Date.parse(span.to)-Date.parse(span.from)>3660*dayMs||!calendar.ids().length)return snapshot;
  const changes=new Map<string,number>();
  const people=snapshot.people.map(p=>{
    if(!calendar.has(p.id))return p;
    const read=capacityReader(calendar,p.id,snapshot.capacity,snapshot.firstDay);
    let base=0,available=0,fallback=false;
    for(let date=span.from;date<=span.to;date=plusDays(date,1)){
      const day=read(date);
      base+=day.base;
      available+=day.available;
      fallback ||= day.fallback;
    }
    const excused=base-available>1e-8?base-available:0;
    const paid=Math.abs(available-p.paid)<1e-8?p.paid:Math.max(0,available);
    changes.set(p.id,p.paid-paid);
    return {...p,paid,leaveHours:excused,leaveFallback:fallback,availableOn:(d:string)=>read(d).available};
  });
  // Benchmarks with hidden members must never be reconstructed by looking
  // up employees outside the server-authorised report.
  const groups=snapshot.groups.map(group=>{
    const ids=group.ids??(group.code==="company"&&group.people===people.length?people.map(p=>p.id):[]);
    if(!ids.length || ids.length!==group.people)return group;
    return {...group,paid:Math.max(0,group.paid-ids.reduce((n,id)=>n+(changes.get(id)??0),0))};
  });
  return {...snapshot,people,groups};
}

type Staff = {id:string;name:string;email?:string|null};
type PayrollPerson = {email:string;full_name:string;employee_no?:string|null;active?:boolean;employment_start?:string|null};
const normalized = (email?:string|null)=>email?.trim().toLowerCase();

// Only payroll administrators receive this report. Staff IDs link leave
// to the roster. The ledger has a separate directory with its own keys.
export function payrollLeave(calendar:LeaveCalendar,staff:Staff[],people:PayrollPerson[],span:Span){
  return calendar.ids().flatMap(uid=>{
    const user=staff.find(p=>p.id===uid);
    const email=normalized(user?.email);
    const match=email && staff.filter(p=>normalized(p.email)===email).length===1
      ?people.filter(p=>normalized(p.email)===email):[];
    const person=match.length===1?match[0]:undefined;
    return calendar.range(uid,span).map(d=>{
      const check=!person?"Check employee link":person.active===false?"Inactive payroll record":
        person.employment_start && person.employment_start>d.date?"Before employment":"";
      return {uid,name:user?.name||"Unknown staff member",number:person?.employee_no,check,
        date:d.date,pay:d.pay,label:d.label,full:d.blocked[0][0]===0&&d.blocked[0][1]===1440,
        fallback:d.fallback,away:d.away};
    });
  }).sort((a,b)=>a.date.localeCompare(b.date)||a.name.localeCompare(b.name));
}
