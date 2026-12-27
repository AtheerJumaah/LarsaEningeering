// Exercise both real TypeScript modules with isolated session stores and fictional data.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const ts=createRequire(import.meta.url)("typescript");
const key="larsa-hours-login-v1";
const id="fixture";
const fresh="a".repeat(64),old="b".repeat(64);
const stored=(proof,person=id)=>JSON.stringify({person,proof});
const expired={error:{code:"42501",message:"Sign in again with your Larsa password to manage projects."}};
function fixture(){
  const storage=()=>{const m=new Map();return {getItem:k=>m.get(k)??null,setItem:(k,v)=>m.set(k,v),removeItem:k=>m.delete(k)}};
  const sessionStorage=storage(),localStorage=storage(),calls=[];
  const client={
    functions:{invoke:async(name,{body})=>{
      calls.push(name);
      assert.equal(body.person,id);
      return {data:body.password==="fixture-entry"?{ok:true,proof:fresh}:{ok:false}};
    }},
    rpc:async(name,body)=>{
      assert.equal(name,"acct_manage_workspace_project");
      assert.equal(body.p_person,id);
      assert.equal("password" in body,false);
      calls.push(body.p_action);
      return body.p_proof===fresh?{data:{ok:true,can_delete:true}}:expired;
    }
  };
  const modules={"./supabase/client":{getSupabaseClient:()=>client}};
  for(const name of ["hoursSession","accountingProjectAccess"]){
    const text=readFileSync(new URL("../lib/"+name+".ts",import.meta.url),"utf8");
    const {outputText}=ts.transpileModule(text,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});
    const api={};
    new Function("exports","require","window","sessionStorage","localStorage",outputText)(
      api,path=>modules[path],{sessionStorage,localStorage},sessionStorage,localStorage);
    modules["./"+name]=api;
  }
  const user={person:id,keep:true,active:()=>true};
  const run=(action="access",password)=>modules["./accountingProjectAccess"].accountingProjectRequest(user,action,"test-project","version",password);
  return {run,client,sessionStorage,localStorage,calls,user};
}

test("same-account remembered verification can replace a stale tab copy only after server acceptance",async()=>{
  const f=fixture();
  f.sessionStorage.setItem(key,stored(old));
  f.localStorage.setItem(key,stored(fresh));
  assert.equal((await f.run()).ok,true);
  assert.equal((await f.run("archive")).ok,true);
  assert.deepEqual(f.calls,["access","access","archive"]);
  assert.equal(f.sessionStorage.getItem(key),stored(fresh));
});
test("missing grant can be verified in place, separately from any project write",async()=>{
  const f=fixture(); f.user.keep=false;
  assert.equal((await f.run()).needsVerification,true);
  assert.equal((await f.run("access","wrong-fixture")).failed,true);
  assert.equal((await f.run("access","fixture-entry")).ok,true);
  assert.deepEqual(f.calls,["staff-session","staff-session","access"]);
  assert.equal(f.localStorage.getItem(key),null);
  assert.equal(f.sessionStorage.getItem(key),stored(fresh));
  await assert.rejects(f.run("delete","fixture-entry"),/Verify/);
  assert.equal((await f.run("delete")).ok,true);
});
test("an expired write is never replayed and other users' sessions are ignored",async()=>{
  const f=fixture();
  f.sessionStorage.setItem(key,stored(old)); f.localStorage.setItem(key,stored(fresh));
  assert.equal((await f.run("delete")).needsVerification,true);
  assert.deepEqual(f.calls,["delete"]);
  f.localStorage.setItem(key,stored(fresh,"other"));
  assert.equal((await f.run()).needsVerification,true);
  assert.deepEqual(f.calls,["delete","access"]);
});
test("server role refusal and account changes fail closed",async()=>{
  const f=fixture(); f.sessionStorage.setItem(key,stored(fresh));
  f.client.rpc=async()=>({error:{code:"42501",message:"Only a platform Super Admin can manage projects."}});
  await assert.rejects(f.run(),/Super Admin/);
  f.client.rpc=async()=>{f.user.active=()=>false;return {data:{ok:true}};};
  await assert.rejects(f.run(),/account changed/);
  await assert.rejects(f.run("access","fixture-entry"),/Super Admin/);
  assert.equal(f.calls.length,0);
});
