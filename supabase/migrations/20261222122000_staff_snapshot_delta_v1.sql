-- Read-only, RLS-preserving incremental transfer of the existing staff document.
-- No schema, ledger, policy, or existing document contents are changed.
CREATE OR REPLACE FUNCTION public.staff_snapshot_delta_v1(p_tags jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  WITH snapshot AS MATERIALIZED (
    SELECT data, updated_at FROM public.app_state WHERE store_key='larsaStaffV8'
  ), fields AS MATERIALIZED (
    SELECT j.key, j.value FROM snapshot s CROSS JOIN LATERAL jsonb_each(s.data) j
  ), parts AS MATERIALIZED (
    SELECT 'f:' || key AS part, value
      FROM fields
      WHERE key NOT IN ('logs','history') OR jsonb_typeof(value) <> 'array'
    UNION ALL
    SELECT 'a:' || f.key || ':' || ((e.ord-1)/128)::text, jsonb_agg(e.value ORDER BY e.ord)
      FROM fields f CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN f.key IN ('logs','history') AND jsonb_typeof(f.value)='array'
          THEN f.value ELSE '[]'::jsonb END
      ) WITH ORDINALITY e(value,ord)
      GROUP BY f.key, (e.ord-1)/128
    UNION ALL
    SELECT 'a:' || key || ':0', value FROM fields
      WHERE key IN ('logs','history') AND value='[]'::jsonb
  ), tagged AS MATERIALIZED (
    SELECT part, value, encode(sha256(convert_to(value::text,'UTF8')),'hex') AS tag FROM parts
  )
  SELECT jsonb_build_object(
    'updated_at', s.updated_at,
    'keys', (SELECT jsonb_agg(key) FROM fields),
    'tags', coalesce((SELECT jsonb_object_agg(part,tag) FROM tagged),'{}'::jsonb),
    'parts', coalesce((SELECT jsonb_object_agg(part,value) FROM tagged
       WHERE (p_tags->>part) IS DISTINCT FROM tag),'{}'::jsonb)
  ) FROM snapshot s;
$$;
REVOKE ALL ON FUNCTION public.staff_snapshot_delta_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.staff_snapshot_delta_v1(jsonb) TO authenticated;

