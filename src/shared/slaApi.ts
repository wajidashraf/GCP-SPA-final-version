import { acquirePortalToken, clearPortalToken } from './portalToken';
import { uploadConfig } from './uploadConfig';
import type { SlaConfiguration, SlaConfigurationInput, SlaSummariesResponse } from '../types/sla';

async function slaFetch<T>(path: string, input?: unknown, signal?: AbortSignal): Promise<T> {
  if (!uploadConfig.isConfigured) throw new Error('SLA service is not configured. Contact your administrator.');
  const token = await acquirePortalToken();
  let response: Response;
  try {
    response = await fetch(`${uploadConfig.functionBaseUrl}/api/sla/${path}`, {
      method: input === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, ...(input === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
      cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(input && path === 'configuration'
      ? 'The save result could not be confirmed. Reload revisions before saving again.'
      : 'SLA information is unavailable. Refresh to retry.');
  }
  if (response.status === 401) clearPortalToken();
  const body = await response.json().catch(() => null) as ({ ok?: boolean; error?: string } & T) | null;
  if (!response.ok || !body?.ok) {
    throw new Error(body?.error || (response.status === 404
      ? 'SLA service is unavailable on this site. Contact your administrator.'
      : `SLA information could not be loaded or saved (HTTP ${response.status}).`));
  }
  return body as T;
}

export const listSlaConfigurations = () =>
  slaFetch<{ ok: true; siteId: string; records: SlaConfiguration[]; serverNow: string }>('configuration');

/** Mutations are never automatically replayed after an uncertain result. */
export const saveSlaConfiguration = (input: SlaConfigurationInput) =>
  slaFetch<{ ok: true; record: SlaConfiguration }>('configuration', input);

export async function loadSlaSummaries(requestIds: string[], signal?: AbortSignal): Promise<SlaSummariesResponse> {
  if (requestIds.length > 100) throw new Error('Load SLA summaries in batches of up to 100 requests.');
  const result = await slaFetch<SlaSummariesResponse>('requests', { requestIds }, signal);
  if (!Array.isArray(result.requests) || !Number.isFinite(Date.parse(result.serverNow))) {
    throw new Error('SLA information could not be verified. Refresh to retry.');
  }
  const allowed = new Set(requestIds.map(id => id.toLowerCase()));
  for (const row of result.requests) {
    if (!allowed.has(row.requestId?.toLowerCase()) || !['not_tracked', 'tracked', 'unavailable'].includes(row.trackingState) ||
      !Array.isArray(row.active) || !Array.isArray(row.history)) {
      throw new Error('SLA information could not be verified. Refresh to retry.');
    }
  }
  return result;
}
