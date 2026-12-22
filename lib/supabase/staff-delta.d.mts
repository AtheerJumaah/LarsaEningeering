export function canonicalJsonb(value: unknown): string;
export function splitStaffSnapshot(data: unknown): Record<string, unknown>;
export function prepareStaffDelta(text: string): Promise<{ parts: Record<string, unknown>; tags: Record<string, string> }>;
export function assembleStaffDelta(response: unknown, baseline: { parts: Record<string, unknown>; tags: Record<string, string> }): { data: Record<string, unknown>; updated_at: string };
