import { randomBytes } from 'node:crypto';
import { getRoleConfig } from '../config.js';
import { dvGet, dataverseUrl, DataverseError } from '../dataverse/dataverseClient.js';
import { executeChangeSet, type ChangeSetOperation } from '../dataverse/dataverseBatch.js';
import { isAdminByContactId, listWebRoles } from '../dataverse/webRoles.js';
import { sendTemplatedEmail } from '../email/notifications.js';
import type { PortalUserContact, PortalUserInvitation, PortalUserIo, PortalUserIdentity } from './service.js';

// Native schema/navigation and Single choice verified in GCP-Developer on 5 Nov 2026.
const SINGLE_INVITATION = 756150000;
const INVITATION_NAME = 'GCP Nexus portal user invitation';
const INVITATION_ROLES = 'adx_invitation_mspp_webrole_powerpagecomponent';
const CONTACT_FIELDS = 'contactid,firstname,lastname,emailaddress1,telephone1,_parentcustomerid_value,statecode,adx_identity_username';
const escapeOData = (value: string) => value.replace(/'/g, "''");
type Row = Record<string, unknown>;
type Rows = { value: Row[] };
const mapContact = (row: Row): PortalUserContact => ({
  contactId: String(row.contactid), firstName: String(row.firstname ?? ''), lastName: String(row.lastname ?? ''),
  email: String(row.emailaddress1 ?? ''), phone: String(row.telephone1 ?? ''),
  companyId: typeof row._parentcustomerid_value === 'string' ? row._parentcustomerid_value : null,
  companyName: (row.parentcustomerid_account as { name?: string } | null)?.name ?? null,
  active: row.statecode === 0, localIdentity: typeof row.adx_identity_username === 'string' && row.adx_identity_username.length > 0,
});
const contactQuery = `?$select=${CONTACT_FIELDS}&$expand=parentcustomerid_account($select=name)`;
const nullable = async <T>(read: () => Promise<T>): Promise<T | null> => {
  try { return await read(); } catch (error) { if (error instanceof DataverseError && error.status === 404) return null; throw error; }
};

export function portalInvitationUrl(origin: string, code: string): string {
  // Native redemption route is server-owned. This is not a SPA route or a caller-supplied redirect.
  const path = process.env.PORTAL_USER_INVITATION_PATH?.trim();
  if (!path || !['/Register', '/register/', '/Account/Login/Register'].includes(path)) throw new Error('Native invitation route is not validated/configured');
  const url = new URL(path, origin);
  url.searchParams.set('invitation', code);
  url.searchParams.set('returnUrl', '/');
  return url.href;
}

export const createPortalUserIo = (): PortalUserIo => ({
  isAdmin: isAdminByContactId,
  findContacts: async email => {
    const result = await dvGet<Rows>(`contacts${contactQuery}&$filter=${encodeURIComponent(`emailaddress1 eq '${escapeOData(email)}'`)}&$top=3`);
    return result.value.map(mapContact);
  },
  getContact: id => nullable(async () => mapContact(await dvGet<Row>(`contacts(${id})${contactQuery}`))),
  getAccount: id => nullable(async () => {
    const row = await dvGet<Row>(`accounts(${id})?$select=accountid,name,statecode`);
    return { id: String(row.accountid), name: String(row.name ?? ''), active: row.statecode === 0 };
  }),
  listRoles: listWebRoles,
  hasIdentity: async contactId => {
    const result = await dvGet<Rows>(`adx_externalidentities?$select=adx_externalidentityid&$filter=_adx_contactid_value eq ${contactId}&$top=1`);
    return result.value.length > 0;
  },
  getInvitation: id => nullable(async () => {
    const cfg = getRoleConfig();
    const row = await dvGet<Row>(`adx_invitations(${id})?$select=adx_invitationid,adx_name,adx_type,adx_invitationcode,adx_expirydate,adx_redemptions,statecode,_adx_invitecontact_value,_adx_assigntoaccount_value,_adx_redeemedcontact_value,_mspp_websiteid_value&$expand=${INVITATION_ROLES}($select=${cfg.webRoleIdAttr},${cfg.webRoleNameAttr})`);
    if (row.adx_name !== INVITATION_NAME) throw new Error('Invitation identity marker mismatch');
    return {
      id: String(row.adx_invitationid), contactId: String(row._adx_invitecontact_value ?? ''),
      companyId: String(row._adx_assigntoaccount_value ?? ''), siteId: String(row._mspp_websiteid_value ?? ''),
      code: String(row.adx_invitationcode ?? ''), expiresAt: String(row.adx_expirydate ?? ''),
      roles: ((row[INVITATION_ROLES] ?? []) as Row[]).map(role => ({ id: String(role[cfg.webRoleIdAttr]), name: String(role[cfg.webRoleNameAttr]) })),
      etag: String(row['@odata.etag'] ?? ''), active: row.statecode === 0,
      redemptions: Number(row.adx_redemptions ?? 0), redeemedContactId: typeof row._adx_redeemedcontact_value === 'string' ? row._adx_redeemedcontact_value : null,
      single: row.adx_type === SINGLE_INVITATION,
    };
  }),
  findOtherInvitations: async (contactId, expectedId, siteId) => {
    const result = await dvGet<Rows>(`adx_invitations?$select=adx_invitationid&$filter=_adx_invitecontact_value eq ${contactId} and _mspp_websiteid_value eq ${siteId} and adx_invitationid ne ${expectedId} and statecode eq 0&$top=1`);
    return result.value.length > 0;
  },
  create: async (contact, invitation, actorId) => {
    const cfg = getRoleConfig();
    const operations: ChangeSetOperation[] = [];
    if (contact) operations.push({ method: 'PATCH', path: `contacts(${contact.contactId})`, headers: { 'If-None-Match': '*' }, body: {
      firstname: contact.firstName, lastname: contact.lastName, emailaddress1: contact.email,
      'parentcustomerid_account@odata.bind': `/accounts(${contact.companyId})`,
      adx_identity_logonenabled: true, adx_identity_locallogindisabled: true,
    } });
    operations.push({ method: 'PATCH', path: `adx_invitations(${invitation.id})`, headers: { 'If-None-Match': '*' }, body: {
      adx_name: INVITATION_NAME, adx_type: SINGLE_INVITATION, adx_invitationcode: invitation.code,
      adx_expirydate: invitation.expiresAt, adx_maximumredemptions: 1,
      'adx_inviteContact@odata.bind': `/contacts(${invitation.contactId})`,
      'adx_assignToAccount@odata.bind': `/accounts(${invitation.companyId})`,
      'adx_invitercontact@odata.bind': `/contacts(${actorId})`,
      'mspp_websiteid@odata.bind': `/powerpagesites(${invitation.siteId})`,
    } });
    // Enhanced native N:N relationships require explicit association operations;
    // deep collection binding on invitation upsert fails in Dataverse.
    for (const role of invitation.roles) operations.push({
      method: 'POST', path: `adx_invitations(${invitation.id})/${INVITATION_ROLES}/$ref`, headers: {},
      body: { '@odata.id': dataverseUrl(`${cfg.webRoleEntitySet}(${role.id})`) },
    });
    await executeChangeSet(operations);
  },
  renew: async (invitation, code, expiresAt) => executeChangeSet([{ method: 'PATCH', path: `adx_invitations(${invitation.id})`, headers: { 'If-Match': invitation.etag }, body: { adx_invitationcode: code, adx_expirydate: expiresAt } }]),
  send: async (contact: PortalUserContact, invitation: PortalUserInvitation, identity: PortalUserIdentity) => {
    const invitationUrl = portalInvitationUrl(identity.portalOrigin, invitation.code);
    await sendTemplatedEmail({
      subject: 'You are invited to GCP Nexus', recipients: [contact.email],
      data: {
        name: `${contact.firstName} ${contact.lastName}`.trim(), company: contact.companyName ?? '',
        roles: invitation.roles.map(role => role.name).join(', '), invitationUrl,
        expiry: new Intl.DateTimeFormat('en-MY', { timeZone: 'Asia/Kuala_Lumpur', dateStyle: 'full', timeStyle: 'short' }).format(new Date(invitation.expiresAt)) + ' MYT',
      },
      blocks: [
        { type: 'heading', text: 'Welcome to GCP Nexus' },
        { type: 'paragraph', text: 'Hello {{name}}, an administrator has added your portal profile and invited you to GCP Nexus.' },
        { type: 'fields', rows: [{ label: 'Company', value: '{{company}}' }, { label: 'Portal roles on acceptance', value: '{{roles}}' }, { label: 'Invitation expires', value: '{{expiry}}' }] },
        { type: 'paragraph', text: 'Use the invitation below to finish registration with your approved Microsoft work or guest identity. Your selected portal roles will apply when you redeem it. This link is confidential and can be used once.' },
        { type: 'button', label: 'Accept portal invitation', href: '{{invitationUrl}}' },
        { type: 'paragraph', text: 'Access also requires an accepted Microsoft identity and any access grant for a private site. If Microsoft sign-in or site access is unavailable, contact your portal administrator. No portal password is included or required in this email.' },
      ],
    });
  },
  now: () => Date.now(),
  newCode: () => randomBytes(32).toString('base64url'),
});
