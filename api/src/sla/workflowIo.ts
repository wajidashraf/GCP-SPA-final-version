import { createHash } from 'node:crypto';
import { getRoleConfig, type RoleConfig } from '../config.js';
import { getConfiguredSignatureHostname } from '../sharepoint/uploadToSharePoint.js';
import { dvGet, dataverseUrl, DataverseError } from '../dataverse/dataverseClient.js';
import { currentPortalBaseUrl, currentPowerPageSiteId } from '../dataverse/dataverseEnv.js';
import { executeChangeSet, type ChangeSetOperation } from '../dataverse/dataverseBatch.js';
import { readBookingCollection } from '../dataverse/engagementBookingIo.js';
import { assertGuid, getContactWebRoles } from '../dataverse/webRoles.js';
import { bookingChoices } from '../../generated/bookingChoices.js';
import { loadPublishedSlaConfiguration, loadSlaCalendarVersions } from './configurationStore.js';
import { authorizeWorkflowAccess } from './accessPolicy.js';
import { resolveSlaResponsibility } from './assignmentResolver.js';
import { signatureSectionForRequest, type SignatureSection } from './signatureSections.js';
import { prepareLifecycleNotifications } from './lifecycleNotifications.js';
import type { SlaCalendars, SlaContactSnapshot, SlaPolicy, SlaStepKey, SlaTrackingDocument } from './types.js';
import type { WorkflowIo, WorkflowRequest, WorkflowSignatureMutation } from './workflowService.js';

type Row = Record<string, unknown>;
type Get = <T>(path: string, headers?: Record<string, string>) => Promise<T>;
const REQUEST_SELECT = 'gcp_requestid,gcp_requeststatus,gcp_category,gcp_mattertype,gcp_soacode,_gcp_requestorname_value,_gcp_company_value,gcp_acknowledgement,gcp_outcome,gcp_lastupdateddate,gcp_reviewercomments,gcp_slatrackingjson';
const CONTACT_SELECT = 'contactid,fullname,emailaddress1,statecode,_parentcustomerid_value';
const SIGNATURE_SELECT = 'gcp_signatureid,gcp_name,gcp_signurl,_gcp_request_value,_gcp_signatory_value';
const LOOKUP_HEADERS = { Prefer: 'odata.include-annotations="Microsoft.Dynamics.CRM.lookuplogicalname"' };
const PREPARED_GROUP = bookingChoices.signatoryGroupChoices.find(group => group.label === 'Prepared')!.value;
const CONFIRMED_GROUP = bookingChoices.signatoryGroupChoices.find(group => group.label === 'Confirmed')!.value;
const normalized = (value: unknown): string => typeof value === 'string' ? value.trim().toLowerCase() : '';
const same = (a: unknown, b: unknown): boolean => Boolean(normalized(a)) && normalized(a) === normalized(b);
const escaped = (value: string): string => value.replace(/'/g, "''");
const snapshot = (row: Row): SlaContactSnapshot => ({ contactId: normalized(row.contactid), displayName: String(row.fullname ?? ''), email: normalized(row.emailaddress1) });
const account = (row: Row): string | null => row['_parentcustomerid_value@Microsoft.Dynamics.CRM.lookuplogicalname'] === 'account' ? normalized(row._parentcustomerid_value) || null : null;
const failure = (message: string, status = 503): never => { throw new DataverseError(message, status); };

export interface WorkflowIoOptions {
  selectedSlotId?: string | null;
  /** Dependency overrides exercise the production query/authorization path in tests. */
  dependencies?: {
    get?: Get;
    transact?: (operations: readonly ChangeSetOperation[]) => Promise<void>;
    siteId?: () => string | undefined;
    portalBaseUrl?: () => string | undefined;
    roleConfig?: () => RoleConfig;
    getRoles?: typeof getContactWebRoles;
    apiBase?: () => string;
    sharepointHostname?: () => string;
    configuration?: (siteId: string, category: number, matter: number) => Promise<{ policy: SlaPolicy } | null>;
    calendars?: (siteId: string, versions: string[]) => Promise<Map<string, SlaCalendars[string]>>;
  };
}

/** Only configured SharePoint HTTPS URLs can be saved or used as evidence. */
export function isUsableWorkflowSignatureUrl(value: unknown, hostname: string): value is string {
  if (typeof value !== 'string' || !value.trim() || !hostname) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname.toLowerCase() === hostname.toLowerCase() && !url.username && !url.password && (!url.port || url.port === '443') && url.pathname !== '/';
  } catch { return false; }
}

export function workflowSignatureId(operationId: string, requestId: string, contactId: string, section: string): string {
  const bytes = createHash('sha256').update(JSON.stringify(['gcp-workflow-signature-v1', operationId, requestId.toLowerCase(), contactId.toLowerCase(), section])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x50; bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createWorkflowIo(options: WorkflowIoOptions = {}): WorkflowIo {
  const deps = options.dependencies ?? {};
  const portal = (deps.portalBaseUrl ?? currentPortalBaseUrl)()?.toLowerCase();
  const ticketStatusEnabled = Boolean(portal) && (process.env.REQUEST_TICKET_STATUS_ENABLED_PORTALS ?? '')
    .split(',').some(value => value.trim().replace(/\/+$/, '').toLowerCase() === portal);
  const requestSnapshots = new Map<string, WorkflowRequest>();
  const get = deps.get ?? dvGet;
  const cfg = () => (deps.roleConfig ?? getRoleConfig)();
  const site = (expected?: string): string => {
    const id = (deps.siteId ?? currentPowerPageSiteId)();
    if (!id) return failure('A server-pinned Power Pages site is required.');
    assertGuid(id, 'site ID');
    if (expected && !same(id, expected)) return failure('Workflow identity does not match the authenticated site.', 403);
    return id.toLowerCase();
  };
  const list = (path: string) => readBookingCollection(path, <T>(p: string) => get<T>(p, LOOKUP_HEADERS), (deps.apiBase ?? (() => dataverseUrl('')))());
  const contact = async (id: string) => { assertGuid(id, 'contact ID'); return get<Row>(`contacts(${id})?$select=${CONTACT_SELECT}`, LOOKUP_HEADERS); };
  const contacts = async () => (await list(`contacts?$select=${CONTACT_SELECT}&$filter=statecode eq 0`)).filter(row => row.statecode === 0);
  const roster = () => list('gcp_signatorymember1s?$select=gcp_signatorymember1id,gcp_email,gcp_group,gcp_preparedcount,gcp_confirmcount');
  const assignedRoles = async (contactId: string) => {
    if (deps.getRoles) return deps.getRoles(contactId);
    const config = cfg();
    const rows = await list(`contacts(${contactId})/${config.webRoleContactNav}?$select=${config.webRoleIdAttr},${config.webRoleNameAttr}&$filter=_powerpagesiteid_value eq ${site()}`);
    return rows.map(row => ({ id: String(row[config.webRoleIdAttr] ?? ''), name: String(row[config.webRoleNameAttr] ?? '') }));
  };
  const rolePool = async (role: string): Promise<Row[]> => {
    const config = cfg();
    const filter = `statecode eq 0 and ${config.webRoleContactNav}/any(r:r/${config.webRoleNameAttr} eq '${escaped(role)}' and r/_powerpagesiteid_value eq ${site()})`;
    return (await list(`contacts?$select=${CONTACT_SELECT}&$filter=${encodeURIComponent(filter)}`)).filter(row => row.statecode === 0);
  };
  const member = (person: Row, members: Row[], group: number) => Boolean(normalized(person.emailaddress1)) && members.some(row => row.gcp_group === group && same(row.gcp_email, person.emailaddress1));
  const signatures = (id: string) => list(`gcp_signatures?$select=${SIGNATURE_SELECT}&$filter=_gcp_request_value eq ${id}`);
  const host = async () => {
    if (deps.sharepointHostname) return deps.sharepointHostname();
    return getConfiguredSignatureHostname();
  };
  const ownsSignature = (row: Row, person: Row, hoc: boolean, allContacts: Row[]) => {
    if (hoc) return same(row._gcp_signatory_value, person.contactid) && normalized(row.gcp_name) === 'hoc';
    if (normalized(row.gcp_name) === 'hoc') return false;
    if (normalized(row._gcp_signatory_value)) return same(row._gcp_signatory_value, person.contactid);
    // A legacy email-only row is attributable only to one active contact.
    return same(row.gcp_name, person.emailaddress1) && allContacts.filter(candidate => same(candidate.emailaddress1, person.emailaddress1)).length === 1;
  };
  const readRequest = async (id: string): Promise<WorkflowRequest> => {
    const siteId = site(); assertGuid(id, 'request ID');
    const row = await get<Row>(`gcp_requests(${id})?$select=${REQUEST_SELECT}`);
    if (!same(row.gcp_requestid, id) || typeof row['@odata.etag'] !== 'string' || !/^W\/"[^"\r\n]+"$/.test(row['@odata.etag'])) return failure('The current request identity and version could not be verified.');
    if (row.gcp_slatrackingjson !== undefined && row.gcp_slatrackingjson !== null && row.gcp_slatrackingjson !== '') {
      try {
        if (typeof row.gcp_slatrackingjson !== 'string') throw new Error('Invalid document');
        const document = JSON.parse(row.gcp_slatrackingjson) as Row | null;
        if (!document || document.schemaVersion !== 1 || document.siteId !== siteId || document.requestId !== normalized(row.gcp_requestid) || !Array.isArray(document.events) || !Array.isArray(document.steps) || !Array.isArray(document.notifications)) throw new Error('Invalid document');
      } catch { return failure('SLA tracking document identity or schema mismatch.'); }
    }
    const request = { id: normalized(row.gcp_requestid), row, etag: row['@odata.etag'] };
    requestSnapshots.set(request.id, request);
    return request;
  };
  const resolveContacts: WorkflowIo['resolveContacts'] = async (key, request) => {
    site();
    const [all, members, verifiers, reviewers, hocs, endorsers] = await Promise.all([contacts(), roster(), rolePool('Verifier'), rolePool('Reviewer'), rolePool('HOC'), rolePool('Endorser')]);
    let slotId = options.selectedSlotId;
    if (slotId === undefined) {
      const engagements = await list(`gcp_engagementses?$select=gcp_engagementsid,_gcp_slot_value,gcp_engagementstatus,createdon&$filter=_gcp_request_value eq ${request.id} and (gcp_engagementstatus eq ${bookingChoices.ENGAGEMENT_STATUS_SCHEDULED} or gcp_engagementstatus eq ${bookingChoices.ENGAGEMENT_STATUS_COMPLETED})&$orderby=createdon desc,gcp_engagementsid desc`);
      slotId = normalized(engagements.find(row => normalized(row._gcp_slot_value))?._gcp_slot_value) || null;
    }
    let slotReviewerIds: string[] | null = null;
    if (slotId) {
      assertGuid(slotId, 'slot ID');
      const slot = await get<Row>(`gcp_slots(${slotId})?$select=_gcp_attendee_value,_gcp_attendee_1_value,_gcp_attendee_2_value`);
      slotReviewerIds = ['_gcp_attendee_value', '_gcp_attendee_1_value', '_gcp_attendee_2_value'].map(field => normalized(slot[field])).filter(Boolean);
      // A selected slot with no eligible contacts must not broadcast to unrelated reviewers.
      if (!slotReviewerIds.length && ['reviewer_approval', 'reviewer_rereview', 'acknowledgement'].includes(key)) return [];
    }
    const requester = all.find(person => same(person.contactid, request.row._gcp_requestorname_value));
    return resolveSlaResponsibility(key, { requester: requester ? snapshot(requester) : null, verifiers: verifiers.map(snapshot), reviewers: reviewers.map(snapshot),
      prepared: all.filter(person => member(person, members, PREPARED_GROUP)).map(snapshot), confirmed: all.filter(person => member(person, members, CONFIRMED_GROUP)).map(snapshot),
      hocs: hocs.filter(person => same(account(person), request.row._gcp_company_value)).map(snapshot), endorsers: endorsers.map(snapshot), slotReviewerIds });
  };
  return {
    ticketStatusEnabled,
    now: () => new Date().toISOString(), readRequest, resolveContacts,
    authorize: async (action, request, identity, input) => {
      site(identity.siteId); assertGuid(identity.contactId, 'contact ID');
      const [person, roles, members] = await Promise.all([contact(identity.contactId), assignedRoles(identity.contactId), roster()]);
      if (!same(person.contactid, identity.contactId)) return failure('The authenticated contact could not be verified.', 403);
      authorizeWorkflowAccess(action, request, input, { contactId: identity.contactId, active: person.statecode === 0, roles: roles.map(role => role.name), adminRole: cfg().adminWebRoleName, companyId: account(person), prepared: member(person, members, PREPARED_GROUP), confirmed: member(person, members, CONFIRMED_GROUP) });
      if (action === 'verify' && input.status === 19) {
        const children = Number(request.row.gcp_mattertype) === 1 ? await list(`gcp_rtprequests?$select=gcp_rtprequestid,gcp_specialproject&$filter=_gcp_request_value eq ${request.id}`) : [];
        if (children.length !== 1 || children[0].gcp_specialproject !== true) return failure('Waiver requires a verified RTP special project.', 400);
      }
    },
    loadConfiguration: async (request, siteId) => {
      site(siteId);
      return (await (deps.configuration ?? loadPublishedSlaConfiguration)(siteId, Number(request.row.gcp_category), Number(request.row.gcp_mattertype)))?.policy ?? null;
    },
    loadCalendars: async (versions, siteId) => { site(siteId); return Object.fromEntries(await (deps.calendars ?? loadSlaCalendarVersions)(siteId, versions)); },
    validateAssociatedData: async (request) => {
      site();
      if (request.row.gcp_acknowledgement !== true) return failure('Request acknowledgement is required.', 400);
      const matter = bookingChoices.matterChoices.find(choice => choice.value === Number(request.row.gcp_soacode)) ?? bookingChoices.matterChoices.find(choice => choice.value === Number(request.row.gcp_mattertype));
      const kind = matter?.code === 'Others' ? 'other' : matter?.code.toLowerCase().replace(/[^a-z]/g, '');
      const source = kind && Object.hasOwn(bookingChoices.REQUEST_CHILD_SOURCE_BY_KIND, kind) ? bookingChoices.REQUEST_CHILD_SOURCE_BY_KIND[kind as keyof typeof bookingChoices.REQUEST_CHILD_SOURCE_BY_KIND] : null;
      if (!source) return failure('Required request data cannot be verified.', 400);
      const rows = await list(`${source.entitySet}?$select=${source.idField}&$filter=${source.parentField} eq ${request.id}`);
      if (!rows.length) return failure('Required request data is missing.', 400);
      if (kind === 'pbl') {
        const bidder = bookingChoices.PBL_BIDDER_SOURCE;
        const children = rows.map(row => { const id = String(row[source.idField]); assertGuid(id, 'PBL ID'); return `${bidder.parentField} eq ${id}`; }).join(' or ');
        if (!(await list(`${bidder.entitySet}?$select=${bidder.idField}&$filter=${encodeURIComponent(children)}`)).length) return failure('At least one PBL bidder is required.', 400);
      }
    },
    getSignatureEvidence: async (action, request, input, identity) => {
      site(identity.siteId);
      const [all, members, saved] = await Promise.all([contacts(), roster(), signatures(request.id)]);
      const person = all.find(row => same(row.contactid, identity.contactId));
      if (!person) return failure('An active signing contact is required.', 403);
      const signatureHost = await host();
      const valid = saved.filter(row => same(row._gcp_request_value, request.id) && isUsableWorkflowSignatureUrl(row.gcp_signurl, signatureHost));
      const inSection = (row: Row, section: SignatureSection) => {
        const mapped = signatureSectionForRequest(request.id, identity.siteId.toLowerCase(), request.row.gcp_slatrackingjson, row);
        return mapped === undefined || mapped === section;
      };
      if (action === 'acceptance') return { hocSigned: valid.some(row => inSection(row, 'hoc') && ownsSignature(row, person, true, all)) };
      if (action === 'complete_review') {
        const thresholds = members.filter(row => row.gcp_group === null);
        if (thresholds.length > 1) return failure('Signature threshold configuration is ambiguous.');
        const preparedCount = thresholds[0]?.gcp_preparedcount ?? 1;
        const confirmCount = thresholds[0]?.gcp_confirmcount ?? 2;
        if (!Number.isSafeInteger(preparedCount) || Number(preparedCount) < 1 || !Number.isSafeInteger(confirmCount) || Number(confirmCount) < 1) return failure('Signature threshold configuration is invalid.');
        const count = (group: number, section: SignatureSection) => new Set(all.filter(actor => member(actor, members, group) && valid.some(row => inSection(row, section) && ownsSignature(row, actor, false, all))).map(actor => normalized(actor.emailaddress1))).size;
        return { thresholdsMet: count(PREPARED_GROUP, 'prepare') >= Number(preparedCount) && count(CONFIRMED_GROUP, 'confirm') >= Number(confirmCount) };
      }
      if (action !== 'signature' || !input.section) return {};
      const hoc = input.section === 'hoc';
      const current = valid.find(row => inSection(row, input.section!) && ownsSignature(row, person, hoc, all));
      if (current) {
        const id = String(current.gcp_signatureid); assertGuid(id, 'saved signature ID');
        return { signature: { id, contactId: identity.contactId, section: input.section, usable: true } };
      }
      let signUrl: unknown = input.signUrl;
      if (input.existingSignatureId) {
        assertGuid(input.existingSignatureId, 'signature ID');
        const existing = await get<Row>(`gcp_signatures(${input.existingSignatureId})?$select=${SIGNATURE_SELECT}`);
        if (!same(existing.gcp_signatureid, input.existingSignatureId) || !ownsSignature(existing, person, hoc, all) || !isUsableWorkflowSignatureUrl(existing.gcp_signurl, signatureHost)) return failure('The reusable signature does not belong to the current signatory.', 403);
        signUrl = existing.gcp_signurl;
        if (input.signUrl !== undefined && input.signUrl !== signUrl) return failure('Reusable signature URL does not match saved evidence.', 400);
      }
      if (!isUsableWorkflowSignatureUrl(signUrl, signatureHost)) return failure('A valid configured SharePoint signature URL is required.', 400);
      const mutation: WorkflowSignatureMutation = { id: workflowSignatureId(input.operationId, request.id, identity.contactId, input.section), contactId: identity.contactId, section: input.section, usable: true,
        body: { gcp_name: hoc ? 'HOC' : normalized(person.emailaddress1), gcp_signurl: signUrl, 'gcp_Request@odata.bind': `/gcp_requests(${request.id})`, 'gcp_Signatory@odata.bind': `/contacts(${identity.contactId})` } };
      return { signature: mutation };
    },
    commit: async (requestId, etag, parentBody, signature) => {
      site(); assertGuid(requestId, 'request ID');
      if (!/^W\/"[^"\r\n]+"$/.test(etag)) return failure('A concrete request version is required.', 400);
      let body = parentBody;
      if (typeof parentBody.gcp_slatrackingjson === 'string') {
        const request = requestSnapshots.get(requestId) ?? await readRequest(requestId);
        if (request.etag !== etag) return failure('The workflow changed before notification intents could be saved.', 409);
        const input = { operationId: 'lifecycle-prepare' };
        const document = await prepareLifecycleNotifications(JSON.parse(parentBody.gcp_slatrackingjson) as SlaTrackingDocument,
          { ...request.row, ...parentBody }, key => resolveContacts(key, request, input));
        body = { ...parentBody, gcp_slatrackingjson: JSON.stringify(document) };
      }
      const metadata = await get<{ IsOptimisticConcurrencyEnabled?: boolean }>("EntityDefinitions(LogicalName='gcp_request')?$select=IsOptimisticConcurrencyEnabled");
      if (metadata.IsOptimisticConcurrencyEnabled !== true) return failure('Workflow requires request optimistic concurrency.');
      const operations: ChangeSetOperation[] = [{ method: 'PATCH', path: `gcp_requests(${requestId})`, headers: { 'If-Match': etag }, body }];
      if (signature?.body) { assertGuid(signature.id, 'signature ID'); operations.push({ method: 'PATCH', path: `gcp_signatures(${signature.id})`, headers: { 'If-None-Match': '*' }, body: signature.body }); }
      await (deps.transact ?? executeChangeSet)(operations);
    },
  };
}

/** Fresh assignment reads for each timer dispatch; no cross-caller cache. */
export async function resolveCurrentSlaContacts(stepKey: SlaStepKey, requestId: string, selectedSlotId?: string | null): Promise<SlaContactSnapshot[]> {
  const io = createWorkflowIo({ selectedSlotId });
  return io.resolveContacts(stepKey, await io.readRequest(requestId), { operationId: 'assignment-refresh' });
}
