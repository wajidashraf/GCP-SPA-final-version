import { createHash, randomUUID } from 'node:crypto';
import { dataverseUrl, DataverseError, dvGet } from '../dataverse/dataverseClient.js';
import { executeChangeSet, type ChangeSetOperation } from '../dataverse/dataverseBatch.js';
import { isAdminByContactId } from '../dataverse/webRoles.js';
import { bookingChoices } from '../../generated/bookingChoices.js';
import { resolvePolicy, validateCalendar, validatePolicy } from './policy.js';
import type { BusinessCalendar, SlaPolicy } from './types.js';

type Row = Record<string, unknown> & { id: string };
type ConfigurationType = 'policy' | 'holidays';
export interface ConfigurationIdentity { siteId: string; contactId: string }
export interface ConfigurationRecord {
  id: string;
  name: string;
  configurationType: ConfigurationType;
  version: number;
  status: 'Draft' | 'Published' | 'Retired';
  document: Record<string, unknown>;
  etag: string;
  publishedOn: string | null;
}
export interface ConfigurationIo {
  isAdmin: (contactId: string) => Promise<boolean>;
  list: (siteId: string) => Promise<Row[]>;
  recordPath: (id: string) => Promise<string>;
  ensureConcurrency: () => Promise<void>;
  transact: (operations: readonly ChangeSetOperation[]) => Promise<void>;
  now: () => number;
  newId: () => string;
}
export class SlaConfigurationError extends Error {
  constructor(message: string, public status: number) { super(message); this.name = 'SlaConfigurationError'; }
}
const error = (message: string, status = 400): never => { throw new SlaConfigurationError(message, status); };
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const etag = (value: unknown): value is string => typeof value === 'string' && /^W\/"[^"\r\n]+"$/.test(value);
const site = (value: unknown): string => uuid(value) ? value.toLowerCase() : error('A mapped SLA site is required.', 503);
const integrity = (message = 'SLA configuration integrity could not be verified.'): never => error(message, 503);
const scopeKey = (siteId: string, type: ConfigurationType, document: Record<string, unknown>): string => {
  if (type === 'holidays') return `${siteId}|holidays`;
  for (const key of ['category', 'matter']) {
    if (document[key] !== undefined && document[key] !== null && !Number.isSafeInteger(document[key])) error(`${key} must be an integer or null.`);
  }
  return `${siteId}|policy|category:${document.category ?? '*'}|matter:${document.matter ?? '*'}`;
};
const headId = (scope: string): string => {
  const bytes = createHash('sha256').update(`gcp-nexus-sla-publication-head-v1:${scope}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
interface Envelope { schemaVersion: 1; siteId: string; document: Record<string, unknown>; publication?: { actorContactId: string; publishedAt: string } }
interface Head { schemaVersion: 1; siteId: string; scopeKey: string; activeId: string; lastVersion: number }
const parseJson = (value: unknown): Record<string, unknown> => {
  try { const result: unknown = JSON.parse(String(value)); return object(result) ? result : integrity(); }
  catch (caught) { if (caught instanceof SlaConfigurationError) throw caught; return integrity(); }
};
const decode = (row: Row, siteId: string): ConfigurationRecord => {
  if (!uuid(row.id) || !etag(row['@odata.etag']) || !['policy', 'holidays'].includes(String(row.gcp_configurationtype)) ||
    !['Draft', 'Published', 'Retired'].includes(String(row.gcp_publicationstatus)) ||
    typeof row.gcp_name !== 'string' || !Number.isSafeInteger(row.gcp_version) || Number(row.gcp_version) < 1) return integrity();
  const envelope = parseJson(row.gcp_configurationjson);
  if (envelope.schemaVersion !== 1 || envelope.siteId !== siteId || !object(envelope.document)) return integrity();
  const document = envelope.document;
  if (document.siteId !== siteId || document.version !== row.id ||
    row.gcp_scopekey !== scopeKey(siteId, row.gcp_configurationtype as ConfigurationType, document)) return integrity();
  const published = row.gcp_publicationstatus !== 'Draft';
  if (published && (!object(envelope.publication) || !uuid(envelope.publication.actorContactId) ||
    typeof row.gcp_publishedon !== 'string' || !Number.isFinite(Date.parse(row.gcp_publishedon)) ||
    typeof envelope.publication.publishedAt !== 'string' ||
    // Dataverse DateTime columns return whole seconds; the JSON audit retains milliseconds.
    Math.floor(Date.parse(envelope.publication.publishedAt) / 1000) !== Math.floor(Date.parse(row.gcp_publishedon) / 1000))) return integrity();
  return { id: row.id, name: row.gcp_name, configurationType: row.gcp_configurationtype as ConfigurationType,
    version: Number(row.gcp_version), status: row.gcp_publicationstatus as ConfigurationRecord['status'],
    document, etag: row['@odata.etag'], publishedOn: published ? new Date(String(row.gcp_publishedon)).toISOString() : null };
};
const decodeHead = (row: Row, siteId: string): Head => {
  const head = parseJson(row.gcp_configurationjson);
  if (head.schemaVersion !== 1 || head.siteId !== siteId || typeof head.scopeKey !== 'string' ||
    head.scopeKey !== row.gcp_scopekey || !head.scopeKey.startsWith(`${siteId}|`) ||
    row.id !== headId(head.scopeKey) || !etag(row['@odata.etag']) ||
    row.gcp_version !== 0 || row.gcp_publicationstatus !== 'Published' ||
    !uuid(head.activeId) || !Number.isSafeInteger(head.lastVersion) || Number(head.lastVersion) < 1) return integrity();
  return head as unknown as Head;
};
const allRows = async (siteId: string, io: ConfigurationIo): Promise<Row[]> => {
  const rows = await io.list(siteId);
  const ids = new Set<string>(); const scopes = new Set<string>(); const revisions = new Set<string>();
  for (const row of rows) {
    if (ids.has(row.id)) return integrity(); ids.add(row.id);
    if (row.gcp_configurationtype === 'publication-head') {
      const head = decodeHead(row, siteId);
      if (scopes.has(head.scopeKey)) return integrity(); scopes.add(head.scopeKey);
    } else {
      decode(row, siteId);
      if (row.gcp_publicationstatus !== 'Draft') {
        const revision = `${row.gcp_scopekey}|${row.gcp_version}`;
        if (revisions.has(revision)) return integrity(); revisions.add(revision);
      }
    }
  }
  for (const row of rows) {
    if (row.gcp_configurationtype === 'publication-head') {
      const head = decodeHead(row, siteId);
      const target = rows.find(candidate => candidate.id === head.activeId);
      if (!target || target.gcp_configurationtype === 'publication-head' || target.gcp_publicationstatus !== 'Published' ||
        target.gcp_scopekey !== head.scopeKey || target.gcp_version !== head.lastVersion) return integrity();
    } else if (row.gcp_publicationstatus !== 'Draft') {
      const headRow = rows.find(candidate => candidate.gcp_configurationtype === 'publication-head' && candidate.gcp_scopekey === row.gcp_scopekey);
      if (!headRow || Number(row.gcp_version) > decodeHead(headRow, siteId).lastVersion) return integrity();
    }
  }
  return rows;
};
const approvedCalendar = (document: unknown): BusinessCalendar => {
  const calendar = validateCalendar(document);
  if (!calendar.approved) error('A calendar must be explicitly approved before publication.');
  return calendar;
};
const publishedPolicy = (document: unknown): SlaPolicy => {
  const policy = validatePolicy(document);
  if (policy.category !== null && !bookingChoices.requestCategoryChoices.some(choice => choice.value === policy.category)) error('Policy category is not a configured Dataverse choice.');
  if (policy.matter !== null && !bookingChoices.matterChoices.some(choice => choice.value === policy.matter)) error('Policy matter is not a configured Dataverse choice.');
  return policy;
};
const validatePublished = (record: ConfigurationRecord): SlaPolicy | BusinessCalendar => {
  try { return record.configurationType === 'policy' ? publishedPolicy(record.document) : approvedCalendar(record.document); }
  catch { return integrity('A published SLA configuration is invalid.'); }
};
const calendarVersions = (siteId: string, versionIds: readonly string[], rows: readonly Row[]): Map<string, BusinessCalendar> => {
  const result = new Map<string, BusinessCalendar>();
  for (const version of new Set(versionIds)) {
    if (!uuid(version)) return integrity('The requested SLA calendar version is invalid.');
    const matches = rows.filter(row => row.id === version && row.gcp_configurationtype === 'holidays' && row.gcp_publicationstatus === 'Published');
    if (matches.length !== 1) return integrity('A pinned SLA calendar version is unavailable.');
    result.set(version, validatePublished(decode(matches[0], siteId)) as BusinessCalendar);
  }
  return result;
};

/** Internal, server-only read. The caller must already have pinned its portal/environment. */
export const loadSlaCalendarVersions = async (siteId: string, versionIds: readonly string[], io: ConfigurationIo = createConfigurationIo()): Promise<Map<string, BusinessCalendar>> => {
  const pinnedSite = site(siteId);
  return calendarVersions(pinnedSite, versionIds, await allRows(pinnedSite, io));
};
/** Active heads select future instances; each returned policy pins an immutable calendar revision. */
export const loadPublishedSlaConfiguration = async (siteId: string, category: number | null, matter: number | null,
  io: ConfigurationIo = createConfigurationIo()): Promise<{ policy: SlaPolicy; calendar: BusinessCalendar } | null> => {
  const pinnedSite = site(siteId); const rows = await allRows(pinnedSite, io);
  const active: SlaPolicy[] = [];
  for (const row of rows.filter(value => value.gcp_configurationtype === 'publication-head')) {
    const head = decodeHead(row, pinnedSite);
    const selected = rows.find(value => value.id === head.activeId);
    if (!selected || selected.gcp_publicationstatus !== 'Published' || selected.gcp_scopekey !== head.scopeKey || selected.gcp_version !== head.lastVersion) return integrity();
    const record = decode(selected, pinnedSite); const document = validatePublished(record);
    if (record.configurationType === 'policy') active.push(document as SlaPolicy);
  }
  let policy: SlaPolicy | null;
  try { policy = resolvePolicy(active, { siteId: pinnedSite, category, matter }); }
  catch { return integrity('Published SLA policies are ambiguous.'); }
  if (!policy) return null;
  const calendar = calendarVersions(pinnedSite, [policy.calendarVersion], rows).get(policy.calendarVersion)!;
  return { policy, calendar };
};

export const createConfigurationStore = (io: ConfigurationIo = createConfigurationIo()) => {
  const authorize = async (identity: ConfigurationIdentity): Promise<string> => {
    const siteId = site(identity.siteId);
    if (!uuid(identity.contactId) || !await io.isAdmin(identity.contactId)) error('Administrator access is required.', 403);
    return siteId;
  };
  const response = (siteId: string, records: ConfigurationRecord[]) => ({ ok: true as const, siteId, records, serverNow: new Date(io.now()).toISOString() });
  return {
    read: async (identity: ConfigurationIdentity) => {
      const siteId = await authorize(identity);
      return response(siteId, (await allRows(siteId, io)).filter(row => row.gcp_configurationtype !== 'publication-head').map(row => decode(row, siteId)));
    },
    write: async (input: unknown, identity: ConfigurationIdentity) => {
      const siteId = await authorize(identity);
      if (!object(input) || !['save-draft', 'publish'].includes(String(input.action)) ||
        !['policy', 'holidays'].includes(String(input.configurationType)) || typeof input.name !== 'string' ||
        !input.name.trim() || input.name.trim().length > 200 || !object(input.document)) error('Expected a valid SLA configuration.');
      const raw = input as Record<string, unknown>;
      const type = raw.configurationType as ConfigurationType;
      const submitted = raw.document as Record<string, unknown>;
      if (submitted.siteId !== siteId) error('Configuration site must match the authenticated portal.');
      if (raw.id !== undefined && !uuid(raw.id)) error('Invalid configuration id.');
      if (raw.id !== undefined && !etag(raw.expectedVersion)) error('The draft ETag is required.');
      await io.ensureConcurrency();
      const rows = await allRows(siteId, io);
      const existing = raw.id === undefined ? undefined : rows.find(row => row.id === raw.id);
      if (raw.id !== undefined && !existing) error('This draft is unavailable.', 404);
      const old = existing ? decode(existing, siteId) : undefined;
      if (old && (old.status !== 'Draft' || old.etag !== raw.expectedVersion)) error('This configuration changed or is immutable. Refresh before trying again.', 409);
      if (old && old.configurationType !== type) error('A draft configuration type cannot change.');
      const id = old?.id ?? io.newId();
      if (!uuid(id)) error('The server could not allocate a configuration identity.', 503);
      const document = structuredClone({ ...submitted, schemaVersion: 1, siteId, version: id });
      const scope = scopeKey(siteId, type, document);
      const headRow = rows.find(row => row.gcp_configurationtype === 'publication-head' && row.gcp_scopekey === scope);
      const head = headRow ? decodeHead(headRow, siteId) : undefined;
      let version = old?.version ?? (head?.lastVersion ?? 0) + 1;
      const publishing = raw.action === 'publish';
      if (publishing) {
        try {
          if (type === 'policy') {
            const policy = publishedPolicy(document);
            calendarVersions(siteId, [policy.calendarVersion], rows);
          } else approvedCalendar(document);
        } catch (caught) { error(caught instanceof Error ? caught.message : 'Configuration is not publishable.'); }
        version = (head?.lastVersion ?? 0) + 1;
      }
      const publishedAt = publishing ? new Date(io.now()).toISOString() : null;
      const envelope: Envelope = { schemaVersion: 1, siteId, document,
        ...(publishedAt ? { publication: { actorContactId: identity.contactId.toLowerCase(), publishedAt } } : {}) };
      const json = JSON.stringify(envelope);
      if (json.length > 1_048_576) error('Configuration exceeds Dataverse storage capacity.');
      const body = { gcp_name: String(raw.name).trim(), gcp_scopekey: scope, gcp_configurationtype: type,
        gcp_version: version, gcp_publicationstatus: publishing ? 'Published' : 'Draft', gcp_configurationjson: json, gcp_publishedon: publishedAt };
      const operations: ChangeSetOperation[] = [{ method: 'PATCH', path: await io.recordPath(id),
        headers: old ? { 'If-Match': old.etag } : { 'If-None-Match': '*' }, body }];
      if (publishing) {
        const nextHead: Head = { schemaVersion: 1, siteId, scopeKey: scope, activeId: id, lastVersion: version };
        operations.push({ method: 'PATCH', path: await io.recordPath(headId(scope)),
          headers: headRow ? { 'If-Match': String(headRow['@odata.etag']) } : { 'If-None-Match': '*' },
          body: { gcp_name: 'SLA publication head', gcp_scopekey: scope, gcp_configurationtype: 'publication-head',
            gcp_version: 0, gcp_publicationstatus: 'Published', gcp_configurationjson: JSON.stringify(nextHead), gcp_publishedon: publishedAt } });
      }
      try { await io.transact(operations); }
      catch (caught) {
        if (caught instanceof DataverseError && [409, 412].includes(caught.status)) error('This configuration changed. Refresh before trying again.', 409);
        throw caught;
      }
      // Read the actual committed ETag; no client-generated version is presented as a Dataverse ETag.
      const committed = (await allRows(siteId, io)).find(row => row.id === id);
      if (!committed) error('Configuration commit requires reconciliation. Refresh before trying again.', 503);
      const record = decode(committed!, siteId);
      return { ...response(siteId, [record]), record };
    },
  };
};

interface Metadata { EntitySetName: string; PrimaryIdAttribute: string; IsOptimisticConcurrencyEnabled: boolean }
const metadataChecks = new Map<string, Promise<Metadata>>();
type Get = <T>(path: string) => Promise<T>;
const metadata = async (get: Get, environment: string): Promise<Metadata> => {
  let pending = metadataChecks.get(environment);
  if (!pending) {
    pending = get<Metadata>("EntityDefinitions(LogicalName='gcp_slaconfiguration')?$select=EntitySetName,PrimaryIdAttribute,IsOptimisticConcurrencyEnabled");
    metadataChecks.set(environment, pending);
  }
  try {
    const result = await pending;
    if (!result || typeof result.EntitySetName !== 'string' || typeof result.PrimaryIdAttribute !== 'string' ||
      !/^[a-z][a-z0-9_]*$/i.test(result.EntitySetName) || !/^[a-z][a-z0-9_]*$/i.test(result.PrimaryIdAttribute)) return integrity();
    return result;
  } catch (caught) { metadataChecks.delete(environment); throw caught; }
};
/** All pages stay on the pinned API origin and the exact verified collection. */
export const readConfigurationCollection = async (path: string, get: <T>(path: string) => Promise<T> = dvGet,
  apiBase = dataverseUrl('')): Promise<Record<string, unknown>[]> => {
  const base = new URL(apiBase); const collection = path.split('?')[0];
  const seen = new Set<string>(); const rows: Record<string, unknown>[] = [];
  while (path) {
    if (seen.has(path)) return integrity('Dataverse repeated an SLA configuration page.'); seen.add(path);
    const page = await get<{ value: Record<string, unknown>[]; '@odata.nextLink'?: string }>(path);
    if (!Array.isArray(page.value)) return integrity(); rows.push(...page.value);
    const next = page['@odata.nextLink']; if (!next) break;
    const url = new URL(next, base);
    if (url.origin !== base.origin || url.pathname !== `${base.pathname}${collection}` || url.hash || url.username || url.password) return integrity('Dataverse returned an SLA page outside this environment.');
    path = `${url.pathname.slice(base.pathname.length)}${url.search}`;
  }
  return rows;
};
export const createConfigurationIo = (dependencies: { get?: Get; apiBase?: () => string; isAdmin?: typeof isAdminByContactId } = {}): ConfigurationIo => {
  const get = dependencies.get ?? dvGet;
  const apiBase = dependencies.apiBase ?? (() => dataverseUrl(''));
  const readMetadata = () => metadata(get, apiBase());
  return {
    isAdmin: async contactId => {
      if (!uuid(contactId)) return false;
      const contact = await get<Record<string, unknown>>(`contacts(${contactId})?$select=contactid,statecode`);
      if (typeof contact.contactid !== 'string' || contact.contactid.toLowerCase() !== contactId.toLowerCase() || contact.statecode !== 0) return false;
      return (dependencies.isAdmin ?? isAdminByContactId)(contactId);
    }, now: Date.now, newId: randomUUID,
    ensureConcurrency: async () => { if ((await readMetadata()).IsOptimisticConcurrencyEnabled !== true) error('SLA configuration requires Dataverse optimistic concurrency.', 503); },
    recordPath: async id => `${(await readMetadata()).EntitySetName}(${id})`,
    list: async siteId => {
      const table = await readMetadata();
      const rows = await readConfigurationCollection(`${table.EntitySetName}?$select=${table.PrimaryIdAttribute},gcp_name,gcp_scopekey,gcp_configurationtype,gcp_version,gcp_publicationstatus,gcp_configurationjson,gcp_publishedon&$filter=startswith(gcp_scopekey,'${site(siteId)}|')`, get, apiBase());
      return rows.map(row => ({ ...row, id: String(row[table.PrimaryIdAttribute] ?? '') }));
    },
    transact: executeChangeSet,
  };
};
