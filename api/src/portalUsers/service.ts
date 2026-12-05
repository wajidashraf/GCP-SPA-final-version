import { createHash } from 'node:crypto';

export interface PortalUserIdentity { contactId: string; siteId: string; portalOrigin: string; organization: string }
export interface PortalUserContact {
  contactId: string; firstName: string; lastName: string; email: string; phone: string;
  companyId: string | null; companyName: string | null; active: boolean; localIdentity?: boolean;
}
export interface PortalUserRole { id: string; name: string }
export interface PortalUserInvitation {
  id: string; contactId: string; companyId: string; siteId: string; code: string;
  expiresAt: string; roles: PortalUserRole[]; etag: string; active: boolean;
  redemptions: number; redeemedContactId?: string | null; single: boolean;
}
export interface PortalUserIo {
  isAdmin(contactId: string): Promise<boolean>;
  findContacts(email: string): Promise<PortalUserContact[]>;
  getContact(id: string): Promise<PortalUserContact | null>;
  getAccount(id: string): Promise<{ id: string; name: string; active: boolean } | null>;
  listRoles(): Promise<PortalUserRole[]>;
  hasIdentity(contactId: string): Promise<boolean>;
  getInvitation(id: string): Promise<PortalUserInvitation | null>;
  findOtherInvitations(contactId: string, expectedId: string, siteId: string): Promise<boolean>;
  create(contact: PortalUserContact | null, invitation: Omit<PortalUserInvitation, 'etag' | 'active' | 'redemptions' | 'single'>, actorId: string): Promise<void>;
  renew(invitation: PortalUserInvitation, code: string, expiresAt: string): Promise<void>;
  send(contact: PortalUserContact, invitation: PortalUserInvitation, identity: PortalUserIdentity): Promise<void>;
  now(): number;
  newCode(): string;
}
const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export class PortalUserError extends Error {
  constructor(message: string, public status = 400, public code = 'invalid_input', public existingContact?: ReturnType<typeof publicContact>) { super(message); this.name = 'PortalUserError'; }
}
const fail = (message: string, status = 400, code = 'invalid_input'): never => { throw new PortalUserError(message, status, code); };
const identifier = (value: unknown, label: string): string => typeof value === 'string' && guid.test(value) ? value.toLowerCase() : fail(`Choose a valid ${label}.`);
const text = (value: unknown, label: string, max: number): string => typeof value === 'string' && value.trim() && value.trim().length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim() : fail(`Enter a valid ${label} (${max} characters maximum).`);
const emailValue = (value: unknown): string => {
  const email = text(value, 'email address', 100).toLowerCase();
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) return fail('Enter a valid email address.');
  return email;
};
const publicContact = (contact: PortalUserContact) => ({
  contactId: contact.contactId, firstName: contact.firstName, lastName: contact.lastName,
  fullName: `${contact.firstName} ${contact.lastName}`.trim(), email: contact.email, phone: contact.phone,
  parentAccountId: contact.companyId, parentAccountName: contact.companyName,
});
export const portalUserRecordId = (kind: 'contact' | 'invitation', scope: string, key: string): string => {
  const bytes = createHash('sha256').update(`gcp-nexus-portal-user-v1:${kind}:${scope}:${key}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 80; bytes[8] = (bytes[8] & 63) | 128;
  const value = bytes.toString('hex');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
};
const statusOf = (invitation: PortalUserInvitation, now: number): 'pending' | 'expired' | 'redeemed' =>
  invitation.redemptions > 0 || invitation.redeemedContactId || !invitation.active ? 'redeemed'
    : Date.parse(invitation.expiresAt) <= now ? 'expired' : 'pending';
const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);
const expires = (now: number) => new Date(Math.floor(now / 1000) * 1000 + 7 * 86400000).toISOString();

export const createPortalUserService = (io: PortalUserIo) => {
  const verifyInvitation = (invitation: PortalUserInvitation, contact: PortalUserContact, identity: PortalUserIdentity) => {
    if (invitation.id !== portalUserRecordId('invitation', identity.siteId, contact.contactId) ||
      invitation.siteId !== identity.siteId || invitation.contactId !== contact.contactId || !invitation.single ||
      (contact.companyId !== null && invitation.companyId !== contact.companyId) ||
      !Number.isFinite(Date.parse(invitation.expiresAt)) || !/^[A-Za-z0-9_-]{20,128}$/.test(invitation.code) || !invitation.etag) {
      fail('The invitation does not match this portal user. Review the saved records before retrying.', 409, 'invitation_conflict');
    }
  };
  const rolesFor = async (ids: string[]): Promise<PortalUserRole[]> => {
    const catalog = await io.listRoles();
    return ids.map(id => {
      const role = catalog.find(role => role.id.toLowerCase() === id);
      if (!role || ['anonymous users', 'authenticated users'].includes(role.name.toLowerCase())) return fail('Choose application roles belonging to this portal.');
      return { id: role.id.toLowerCase(), name: role.name };
    });
  };
  const validateStored = async (contact: PortalUserContact, invitation: PortalUserInvitation, identity: PortalUserIdentity) => {
    verifyInvitation(invitation, contact, identity);
    if (!contact.active) fail('This Contact is inactive. Resolve it before inviting the user.', 409, 'inactive_contact');
    if (contact.localIdentity || await io.hasIdentity(contact.contactId)) throw new PortalUserError('This Contact already has a sign-in identity. Use User Role Management to manage existing access.', 409, 'registered_contact', publicContact(contact));
    const matches = await io.findContacts(contact.email.toLowerCase());
    if (matches.length !== 1 || matches[0].contactId !== contact.contactId) fail('Multiple Contacts use this email. Reconcile them before inviting the user.', 409, 'duplicate_email');
    const account = await io.getAccount(invitation.companyId);
    if (!account?.active) fail('Choose an active company.');
    const roles = await rolesFor(invitation.roles.map(role => role.id.toLowerCase()));
    if (!roles.length) fail('The invitation has no selected application roles.', 409, 'invitation_conflict');
    invitation.roles = roles;
  };
  const result = (contact: PortalUserContact, invitation: PortalUserInvitation, emailStatus: 'accepted' | 'failed_or_unknown' | 'not_sent', message: string) => ({
    ok: true as const, contact: publicContact(contact),
    invitation: { id: invitation.id, status: statusOf(invitation, io.now()), expiresAt: invitation.expiresAt, roles: invitation.roles }, emailStatus, message,
  });
  const deliver = async (contact: PortalUserContact, invitation: PortalUserInvitation, identity: PortalUserIdentity) => {
    await validateStored(contact, invitation, identity);
    if (statusOf(invitation, io.now()) === 'redeemed') return fail('This invitation is already redeemed or inactive. Use User Role Management for existing access.', 409, 'invitation_redeemed');
    if (statusOf(invitation, io.now()) === 'expired') return fail('The invitation expired. Renew it explicitly before sending.', 409, 'invitation_expired');
    try {
      await io.send(contact, invitation, identity);
      return result(contact, invitation, 'accepted', 'Portal profile and invitation are ready. The invitation email was accepted for sending. Selected roles apply when the invitation is redeemed; Microsoft sign-in and any private-site access are also required.');
    } catch {
      return result(contact, invitation, 'failed_or_unknown', 'The Contact and invitation are saved, but email acceptance could not be confirmed. You can explicitly resend this invitation. A previous attempt may already have sent the email.');
    }
  };
  return {
    async execute(body: unknown, identity: PortalUserIdentity) {
      if (!await io.isAdmin(identity.contactId)) fail('Only Administrators can add portal users.', 403, 'forbidden');
      if (!guid.test(identity.siteId) || !guid.test(identity.contactId) || new URL(identity.portalOrigin).origin !== identity.portalOrigin || !identity.organization) return fail('Portal identity mapping is unavailable.', 403);
      if (!record(body)) return fail('Expected a portal user JSON object.');
      if (body.action === 'resend' || body.action === 'renew') {
        if (Object.keys(body).some(key => !['action', 'contactId', 'invitationId'].includes(key))) return fail('Unsupported invitation fields.');
        const contactId = identifier(body.contactId, 'Contact');
        const invitationId = identifier(body.invitationId, 'invitation');
        if (invitationId !== portalUserRecordId('invitation', identity.siteId, contactId)) return fail('The invitation does not belong to this portal user.');
        const contact = await io.getContact(contactId);
        const invitation = await io.getInvitation(invitationId);
        if (!contact || !invitation) return fail('The saved Contact or invitation was not found.', 404, 'not_found');
        await validateStored(contact, invitation, identity);
        const status = statusOf(invitation, io.now());
        if (status === 'redeemed') return fail('This invitation is already redeemed or inactive. Manage the existing user instead.', 409, 'invitation_redeemed');
        if (body.action === 'renew') {
          if (status !== 'expired') return fail('This invitation is still valid. Use Resend invitation.', 409, 'invitation_conflict');
          await io.renew(invitation, io.newCode(), expires(io.now()));
          const renewed = await io.getInvitation(invitationId);
          if (!renewed) return fail('The renewed invitation could not be confirmed. Reload before retrying.', 502);
          return deliver(contact, renewed, identity);
        }
        return deliver(contact, invitation, identity);
      }
      if (body.action !== 'create' || Object.keys(body).some(key => !['action', 'firstName', 'lastName', 'email', 'companyId', 'roleIds', 'existingContactId'].includes(key))) return fail('Unsupported portal user action or fields.');
      const firstName = text(body.firstName, 'first name', 50), lastName = text(body.lastName, 'last name', 50);
      const email = emailValue(body.email), companyId = identifier(body.companyId, 'company');
      const existingId = body.existingContactId === undefined ? null : identifier(body.existingContactId, 'existing Contact');
      if (!Array.isArray(body.roleIds) || !body.roleIds.length || body.roleIds.length > 16) return fail('Select at least one application role.');
      const roleIds = body.roleIds.map(value => identifier(value, 'role'));
      if (new Set(roleIds).size !== roleIds.length) return fail('Choose each role only once.');
      const roles = await rolesFor(roleIds);
      const account = await io.getAccount(companyId);
      if (!account?.active) return fail('Choose an active company.');
      const matches = await io.findContacts(email);
      if (matches.length > 1) return fail('Multiple active or inactive Contacts use this email. Reconcile them first.', 409, 'duplicate_email');
      let contact = matches[0];
      if (contact && (!contact.active || (contact.companyId !== null && contact.companyId !== companyId))) return fail('The existing Contact is inactive or belongs to another company. Resolve it in user management.', 409, 'company_conflict');
      if (existingId && contact?.contactId !== existingId) return fail('The selected Contact no longer matches this email. Reload before retrying.', 409, 'existing_contact');
      const newContactId = portalUserRecordId('contact', identity.organization, email);
      const contactId = contact?.contactId ?? newContactId;
      const invitationId = portalUserRecordId('invitation', identity.siteId, contactId);
      const invitation = await io.getInvitation(invitationId);
      if (contact && invitation) {
        await validateStored(contact, invitation, identity);
        if (invitation.companyId !== companyId || !sameIds(invitation.roles.map(role => role.id), roleIds)) return fail('An invitation already exists with different company or roles. Review it before changing access.', 409, 'invitation_conflict');
        if (statusOf(invitation, io.now()) === 'redeemed') throw new PortalUserError('This user already redeemed the invitation. Use User Role Management.', 409, 'invitation_redeemed', publicContact(contact));
        return result(contact, invitation, 'not_sent', 'The Contact and invitation already exist. No email was automatically replayed. Use Resend invitation, or Renew if it expired.');
      }
      if (contact && !existingId) throw new PortalUserError('A Contact already uses this email. Confirm that it is the intended person before reusing it.', 409, 'existing_contact', publicContact(contact));
      if (contact && (contact.localIdentity || await io.hasIdentity(contact.contactId))) throw new PortalUserError('This Contact already has a sign-in identity. Use User Role Management to manage existing access.', 409, 'registered_contact', publicContact(contact));
      if (await io.findOtherInvitations(contactId, invitationId, identity.siteId)) return fail('Another invitation already exists for this Contact. Review it in portal administration.', 409, 'invitation_conflict');
      const newContact: PortalUserContact = { contactId, firstName, lastName, email, phone: '', companyId, companyName: account.name, active: true };
      const pending = { id: invitationId, contactId, companyId, siteId: identity.siteId, code: io.newCode(), expiresAt: expires(io.now()), roles };
      try {
        await io.create(contact ? null : newContact, pending, identity.contactId);
      } catch (error) {
        const reconciled = await io.findContacts(email);
        const saved = await io.getInvitation(invitationId);
        if (reconciled.length === 1 && reconciled[0].contactId === contactId && saved) {
          await validateStored(reconciled[0], saved, identity);
          if (saved.companyId === companyId && sameIds(saved.roles.map(role => role.id), roleIds)) return result(reconciled[0], saved, 'not_sent', 'The records are saved, but the original result was uncertain. No email was automatically replayed. Review and explicitly resend if needed.');
        }
        throw error;
      }
      contact = await io.getContact(contactId) ?? contact;
      const saved = await io.getInvitation(invitationId);
      if (!contact || !saved) return fail('Creation could not be confirmed. Reload before retrying.', 502);
      return deliver(contact, saved, identity);
    },
  };
};
