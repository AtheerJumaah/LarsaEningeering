"use client";

import { getSupabaseClient } from "./supabase/client";

// The main session stores an employee ID for restoration. The server also
// requires an opaque ticket tied to that employee and the Supabase login.
const storageKey="larsa-hours-login-v1";
type Ticket={person:string;proof:string};
let current:Ticket|null=null;
let pending:{person:string;result:Promise<void>}|null=null;
let generation=0;
const valid=(s:unknown):s is string=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s);

function saved(person:string){
  if(current?.person===person)return current.proof;
  for(const place of ["sessionStorage","localStorage"] as const){
    try{
      const ticket=JSON.parse(window[place].getItem(storageKey)||"null");
      if(ticket?.person===person&&valid(ticket.proof))return ticket.proof as string;
    }catch{/* Storage may be unavailable. */}
  }
  return "";
}

function remember(person:string,proof:string,keep:boolean){
  if(!valid(proof))return;
  current={person,proof};
  const data=JSON.stringify(current);
  try{sessionStorage.setItem(storageKey,data)}catch{/* memory only */}
  try{if(keep)localStorage.setItem(storageKey,data);else localStorage.removeItem(storageKey)}catch{/* tab only */}
}

function revoke(person:string,proof:string){
  const client=getSupabaseClient();
  if(client)void Promise.resolve(client.rpc("performance_hours",{
    p_person:person,p_action:"logout",p_input:{},p_proof:proof,
  })).catch(()=>{ /* Local access has already ended. */ });
}

export function endHoursSession(person?:string){
  const who=person||current?.person||pending?.person;
  const proof=who?saved(who):"";
  generation++;current=null;pending=null;
  for(const place of ["sessionStorage","localStorage"] as const){
    try{
      const store=window[place];
      if(!who||JSON.parse(store.getItem(storageKey)||"null")?.person===who)store.removeItem(storageKey);
    }catch{/* Nothing to restore. */}
  }
  if(who)revoke(who,proof);
}

// Called only for a successful password login, never for an employee PIN,
// a page visit, or a remembered identity. This does not delay the workspace.
export function startHoursSession(person:string,password:string,keep:boolean){
  const client=getSupabaseClient();
  if(!client)return;
  const attempt=++generation;
  current=null;
  const abort=new AbortController();
  const timeout=setTimeout(()=>abort.abort(),45000);
  const result=client.functions.invoke("staff-session",{
    body:{person,password},signal:abort.signal
  }).then(({data,error})=>{
    if(error||!data?.ok||!valid(data.proof))return;
    if(generation!==attempt){revoke(person,data.proof);return}
    remember(person,data.proof,keep);
  }).catch(()=>{/* The rest of the app stays available during an outage. */})
    .finally(()=>{clearTimeout(timeout);if(generation===attempt)pending=null});
  pending={person,result};
}

export async function hoursTicket(person:string){
  const revision=generation;
  if(pending?.person===person)await pending.result;
  if(generation!==revision)throw Error("HOURS_VERIFY");
  return {
    proof:saved(person),
    accept:(proof:unknown)=>{
      if(!valid(proof))return;
      if(revision!==generation){revoke(person,proof);return}
      let keep=false;
      try{keep=JSON.parse(localStorage.getItem("larsa-control-session-keep")||"null")?.user?.id===person}catch{}
      remember(person,proof,keep);
    },
  };
}
