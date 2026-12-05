import type { Contact } from '../types/contact';

export type PortalUserInput =
  | { action: 'create'; firstName: string; lastName: string; email: string;
      companyId: string; roleIds: string[]; existingContactId?: string }
  | { action: 'resend' | 'renew'; contactId: string; invitationId: string };

export type InvitationEmailStatus = 'accepted' | 'failed_or_unknown' | 'not_sent';

export interface PortalUserResult {
  ok: true;
  contact: Contact;
  invitation: {
    id: string;
    status: 'pending' | 'expired' | 'redeemed';
    expiresAt: string;
    roles: { id: string; name: string }[];
  };
  emailStatus: InvitationEmailStatus;
  message: string;
}

interface PortalUserErrorBody {
  ok: false;
  error: string;
  code?: string;
  existingContact?: Contact;
}

export class PortalUserApiError extends Error {
  code?: string;
  existingContact?: Contact;

  constructor(message: string, code?: string, existingContact?: Contact) {
    super(message);
    this.name = 'PortalUserApiError';
    this.code = code;
    this.existingContact = existingContact;
  }
}

/** Describes this call only; invitation existence is not proof of past delivery. */
export function getInvitationMailMessage(status: InvitationEmailStatus): string {
  if (status === 'accepted') return 'Invitation email accepted for sending. Delivery is not confirmed.';
  if (status === 'failed_or_unknown') return 'Email sending was not confirmed. The invitation is saved; use the explicit resend action to try again. An earlier email may still arrive.';
  return 'Email was not sent by this action. A saved invitation does not confirm whether an earlier email was sent.';
}

interface PortalUserClientOptions {
  baseUrl: string;
  getToken: () => Promise<string>;
  fetch: typeof fetch;
}

/** Mutations intentionally run once: replay requires a deliberate admin action. */
export function createPortalUserClient(options: PortalUserClientOptions) {
  // Native Window.fetch must keep its global receiver in the Power Pages frame.
  const send = options.fetch.bind(globalThis);
  return async (input: PortalUserInput): Promise<PortalUserResult> => {
    const token = await options.getToken();
    const response = await send(`${options.baseUrl.replace(/\/$/, '')}/api/portalUsers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    let body: PortalUserResult | PortalUserErrorBody | null = null;
    try { body = await response.json() as PortalUserResult | PortalUserErrorBody; } catch { /* unconfirmed response */ }
    if (!response.ok || !body || body.ok !== true) {
      const error = body && body.ok === false ? body : null;
      throw new PortalUserApiError(error?.error ?? `Portal user action could not be confirmed (HTTP ${response.status}). Check the contact before trying again.`, error?.code, error?.existingContact);
    }
    if (!body.contact?.contactId || !body.invitation?.id ||
        !['pending', 'expired', 'redeemed'].includes(body.invitation.status) ||
        !['accepted', 'failed_or_unknown', 'not_sent'].includes(body.emailStatus) ||
        !Array.isArray(body.invitation.roles) || !Number.isFinite(Date.parse(body.invitation.expiresAt))) {
      throw new PortalUserApiError('The portal user result could not be confirmed. Check the contact before trying again.');
    }
    return body;
  };
}

export async function managePortalUser(input: PortalUserInput): Promise<PortalUserResult> {
  const [{ acquirePortalToken }, { uploadConfig }] = await Promise.all([
    import('./portalToken'), import('./uploadConfig'),
  ]);
  if (!uploadConfig.isConfigured) throw new PortalUserApiError('Portal user invitations are not configured. Contact your site administrator.');
  return createPortalUserClient({ baseUrl: uploadConfig.functionBaseUrl, getToken: acquirePortalToken, fetch })(input);
}
