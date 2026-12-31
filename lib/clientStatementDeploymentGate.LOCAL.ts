// Deployment admission only. Server staff proof, Supabase authorization and project scope remain authoritative.
type ProfileConfig = {
  profile?: string; release?: string; vercelEnv?: string; targetEnv?: string; supabaseUrl?: string;
  deploymentHost?: string; branchHost?: string; productionHost?: string;
  previewPerson?: string; previewEmail?: string; previewProject?: string;
};
type StaffIdentity = {
  id?: string; email?: string; access?: string; enabled?: boolean; offboarded?: boolean;
  recycled?: boolean; pendingApproval?: boolean; mustResetPassword?: boolean;
};
export const CLIENT_STATEMENT_PRODUCTION_RELEASE = "v3-guarded-14f54666-empty-v4-a6f5a300";
export const CLIENT_STATEMENT_QA_RELEASE = "qa-v3-native-0325aac0-empty-v4-a6f5a300";
const PROD_DB = "https://fqxknodpkjdmueevafdk.supabase.co";
const QA_DB = "https://gdyexsrcizewwuskpwdf.supabase.co";
const PROD_ORIGINS = new Set(["https://larsaeng.app","https://larsa-eningeering-row3.vercel.app"]);
const QA_PROJECTS = new Set(["qa-statement-c","qa-statement-d","qa-v4-long-20261231","qa-v4-high-20261231","qa-v4-undated-20261231","qa-v4-empty-20261231"]);
const previewHost = (value: unknown): value is string => typeof value === "string"
  && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.vercel\.app$/.test(value);
const hostname = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(value);
const normalizedEmail = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : "";
export function clientStatementProjectId(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const id = (value as { projectId?: unknown }).projectId;
  return typeof id === "string" && id.length > 0 && id.length <= 100 && !/[\u0000-\u001f\u007f]/.test(id) ? id : null;
}
export function clientStatementAdmission(config: ProfileConfig, origin: string,
  person: StaffIdentity | null | undefined, method: unknown, projectId?: string | null): "production" | "protected-preview" | null {
  if (!person || typeof person.id !== "string" || !person.id || !normalizedEmail(person.email)
    || person.access !== "Super Admin" || method !== "email" || person.enabled === false || person.offboarded
    || person.recycled || person.pendingApproval || person.mustResetPassword) return null;
  if (projectId !== undefined && projectId !== null && !clientStatementProjectId({projectId})) return null;
  if (config.profile === "production") {
    return config.release === CLIENT_STATEMENT_PRODUCTION_RELEASE && config.vercelEnv === "production"
      && config.targetEnv === "production" && config.supabaseUrl === PROD_DB && PROD_ORIGINS.has(origin)
      ? "production" : null;
  }
  if (config.profile !== "protected-preview" || config.release !== CLIENT_STATEMENT_QA_RELEASE
    || config.vercelEnv !== "preview" || config.targetEnv !== "preview" || config.supabaseUrl !== QA_DB
    || !previewHost(config.deploymentHost) || !hostname(config.branchHost) || !hostname(config.productionHost)
    || config.deploymentHost === config.branchHost || config.deploymentHost === config.productionHost
    || PROD_ORIGINS.has(origin) || origin !== "https://" + config.deploymentHost
    || typeof config.previewPerson !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(config.previewPerson)
    || config.previewPerson !== person.id || typeof config.previewEmail !== "string"
    || !/^control-qa-owner-[0-9]{8}@example\.invalid$/.test(config.previewEmail)
    || config.previewEmail !== normalizedEmail(person.email) || typeof config.previewProject !== "string"
    || !QA_PROJECTS.has(config.previewProject) || (projectId !== undefined && projectId !== null && projectId !== config.previewProject)) return null;
  return "protected-preview";
}
