import test from "node:test";
import assert from "node:assert/strict";
import { canonicalJsonb, prepareStaffDelta, assembleStaffDelta } from "../lib/supabase/staff-delta.mjs";

const fixture = () => ({
  users: [{id:"U1",role:"engineer"}],
  logs: Array.from({length: 6700}, (_,i)=>({id:i,uid:"U1",stamp:"2026-12-22T03:00:00Z",note:"attendance"})),
  history: Array.from({length: 6700}, (_,i)=>({id:i,delta:-1})),
  obsolete:true,
  org:{departments:[]}
});
async function delta(old, next) {
  const baseline=await prepareStaffDelta(JSON.stringify(old));
  const fresh=await prepareStaffDelta(JSON.stringify(next));
  const response={updated_at:"2026-12-22T03:00:00Z",keys:Object.keys(next),tags:fresh.tags,
    parts:Object.fromEntries(Object.entries(fresh.parts).filter(([k])=>baseline.tags[k]!==fresh.tags[k]))};
  return {baseline,response};
}
test("changed roster and attendance tail reconstruct the exact authoritative snapshot without transferring history", async()=>{
  const old=fixture(), next=structuredClone(old);
  next.users[0].role="admin"; next.logs.push({id:6700,uid:"U1"}); delete next.obsolete; next.newField=[];
  const {baseline,response}=await delta(old,next);
  assert.equal(Object.keys(response.parts).length, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(assembleStaffDelta(response,baseline).data)),next);
  assert.ok(JSON.stringify(response).length < JSON.stringify(next).length * .15);
});
test("missing confirmed pieces and broken chunk manifests cannot become authoritative",async()=>{
  const old=fixture(), next=structuredClone(old); next.logs[0].note="changed";
  const {baseline,response}=await delta(old,next);
  delete response.parts["a:logs:0"];
  assert.throws(()=>assembleStaffDelta(response,baseline),/Missing staff snapshot piece/);
  delete response.tags["a:logs:0"];
  assert.throws(()=>assembleStaffDelta(response,baseline),/Missing staff snapshot array|Incomplete staff snapshot/);
});
test("empty lists and non-array values round-trip; PostgreSQL canonical JSONB key order is stable",async()=>{
  assert.equal(canonicalJsonb({long:"x",bb:2,a:1}),'{"a": 1, "bb": 2, "long": "x"}');
  const old=fixture(), next={users:old.users,logs:[],history:null};
  const {baseline,response}=await delta(old,next);
  assert.deepEqual(JSON.parse(JSON.stringify(assembleStaffDelta(response,baseline).data)),next);
});

