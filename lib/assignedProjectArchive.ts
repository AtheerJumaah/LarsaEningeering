import { getSupabaseClient } from "./supabase/client";

export async function readAssignedProjectArchiveMarkers(ids: string[], current: () => boolean, signal?: AbortSignal) {
  const live = () => current() && !signal?.aborted;
  if (ids.length > 2000 || new Set(ids).size !== ids.length || ids.some(id => typeof id !== "string" || !id || id.length > 200) || !live()) throw Error("Assigned projects unavailable");
  if (!ids.length) return { activeIds: [], unverified: 0 };
  const client = getSupabaseClient();
  if (!client) throw Error("Assigned projects unavailable");
  const activeIds: string[] = [], seen = new Set<string>();
  for (let i = 0; i < ids.length; i += 100) {
    if (!live()) throw Error("Assigned projects changed");
    const chunk = ids.slice(i, i + 100), requested = new Set(chunk);
    const query = client.from("acct_projects").select("id,workspace_archived_at,archived_at").in("id", chunk);
    const { data, error } = await (signal ? query.abortSignal(signal) : query);
    if (!live() || error || !Array.isArray(data) || data.length > chunk.length) throw Error("Assigned projects unavailable");
    for (const row of data) {
      if (!row || !requested.has(row.id) || seen.has(row.id) || !(row.workspace_archived_at === null || typeof row.workspace_archived_at === "string" && Number.isFinite(Date.parse(row.workspace_archived_at))) || !(row.archived_at === null || typeof row.archived_at === "string" && Number.isFinite(Date.parse(row.archived_at)))) throw Error("Assigned projects unavailable");
      seen.add(row.id);
      if (row.workspace_archived_at === null && row.archived_at === null) activeIds.push(row.id);
    }
  }
  return { activeIds, unverified: ids.length - seen.size };
}

// Construction reporting needs both archive markers and an explicit live-data
// classification. Never treat an absent row or missing marker as active.
export async function readActiveConstructionProjectMarkers(ids: string[], current: () => boolean, signal?: AbortSignal) {
  const live = () => current() && !signal?.aborted;
  if (ids.length > 2000 || new Set(ids).size !== ids.length || ids.some(id => typeof id !== "string" || !id || id.length > 200) || !live()) throw Error("Active construction scope unavailable");
  if (!ids.length) return { activeIds: [], unverified: 0 };
  const client = getSupabaseClient();
  if (!client) throw Error("Active construction scope unavailable");
  const activeIds: string[] = [], seen = new Set<string>();
  const marker = (v: unknown) => v === null || typeof v === "string" && Number.isFinite(Date.parse(v));
  for (let i=0; i<ids.length; i+=100) {
    if (!live()) throw Error("Active construction scope changed");
    const chunk=ids.slice(i,i+100),requested=new Set(chunk);
    const query=client.from("acct_projects").select("id,workspace_archived_at,archived_at,is_sample").in("id",chunk);
    const {data,error}=await(signal?query.abortSignal(signal):query);
    if (!live()||error||!Array.isArray(data)||data.length>chunk.length) throw Error("Active construction scope unavailable");
    for (const row of data) {
      if(!row||!requested.has(row.id)||seen.has(row.id)||!marker(row.workspace_archived_at)||!marker(row.archived_at)||typeof row.is_sample!=="boolean") throw Error("Active construction scope unavailable");
      seen.add(row.id);
      if(row.workspace_archived_at===null&&row.archived_at===null&&row.is_sample===false) activeIds.push(row.id);
    }
  }
  return {activeIds,unverified:ids.length-seen.size};
}
