import { useEffect, useRef, useState, type FormEvent } from 'react';
import Modal from 'react-bootstrap/Modal';
import { Loader2, Mail, RefreshCw, ShieldCheck, UserPlus } from 'lucide-react';
import { InlineMessage } from '../ui';
import { CheckboxField, SelectField, TextField } from '../../forms';
import { webRoles } from '../../data/webRoles';
import { ACCOUNTS_WITH_CODE_AND_SECTOR_FILTER, listAccounts } from '../../shared/services/accountService';
import { getInvitationMailMessage, managePortalUser, PortalUserApiError, type PortalUserInput, type PortalUserResult } from '../../shared/portalUserApi';
import type { Account } from '../../types/account';
import type { Contact } from '../../types/contact';
import '../../styles/portal-users.css';

const invitationRoles = webRoles.filter(role => !['Anonymous Users', 'Authenticated Users'].includes(role.name));
const administratorId = invitationRoles.find(role => role.name === 'Administrators')?.id;
const expiryFormatter = new Intl.DateTimeFormat('en-MY', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kuala_Lumpur',
});

interface AddPortalUserModalProps {
  show: boolean;
  onHide: () => void;
  onContactPrepared: (contact: Contact) => void;
  onOpenRoleEditor: (contact: Contact) => void;
}

export default function AddPortalUserModal({ show, onHide, onContactPrepared, onOpenRoleEditor }: AddPortalUserModalProps) {
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [companyId, setCompanyId] = useState('');
  const [roleIds, setRoleIds] = useState<string[]>([]);
  const [adminConfirmed, setAdminConfirmed] = useState(false);
  const [companies, setCompanies] = useState<Account[]>([]);
  const [companiesLoading, setCompaniesLoading] = useState(false);
  const [companiesError, setCompaniesError] = useState<string | null>(null);
  const [companyRefresh, setCompanyRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<PortalUserApiError | null>(null);
  const [result, setResult] = useState<PortalUserResult | null>(null);
  const [rolesError, setRolesError] = useState<string | null>(null);

  useEffect(() => {
    if (!show) return;
    let cancelled = false;
    setCompaniesLoading(true);
    setCompaniesError(null);
    void (async () => {
      try {
        const items: Account[] = [];
        let nextLink: string | undefined;
        const visited = new Set<string>();
        do {
          const page = await listAccounts({ filter: ACCOUNTS_WITH_CODE_AND_SECTOR_FILTER, pageSize: 200, nextLink });
          if (cancelled) return;
          items.push(...page.items);
          nextLink = page.nextLink;
          if (nextLink) {
            const url = new URL(nextLink, window.location.origin);
            if (url.origin !== window.location.origin || url.pathname !== '/_api/accounts' || url.username || url.password || url.hash || visited.has(url.href)) {
              throw new Error('The company list returned an invalid continuation. Reload companies to try again.');
            }
            visited.add(url.href);
            nextLink = `${url.pathname}${url.search}`;
          }
        } while (nextLink);
        setCompanies([...new Map(items.map(item => [item.accountId, item])).values()]);
      } catch (caught) {
        if (!cancelled) setCompaniesError(caught instanceof Error ? caught.message : 'Could not load companies.');
      } finally {
        if (!cancelled) setCompaniesLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [show, companyRefresh]);

  const needsAdminConfirmation = Boolean(administratorId && roleIds.includes(administratorId));
  const existing = error?.existingContact;
  const canReuse = error?.code === 'existing_contact' && existing &&
    Boolean(companyId) && (!existing.parentAccountId || existing.parentAccountId.toLowerCase() === companyId.toLowerCase());
  const openExistingUser = existing && ['registered_contact', 'invitation_redeemed'].includes(error?.code ?? '');

  const changeProfile = (update: () => void) => {
    update();
    setError(null);
  };

  const execute = async (input: PortalUserInput) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await managePortalUser(input);
      setResult(next);
      onContactPrepared(next.contact);
    } catch (caught) {
      if (caught instanceof PortalUserApiError && ['invitation_redeemed', 'invitation_expired'].includes(caught.code ?? '')) {
        const status = caught.code === 'invitation_redeemed' ? 'redeemed' : 'expired';
        setResult(current => current ? { ...current, invitation: { ...current.invitation, status } } : null);
      }
      setError(caught instanceof PortalUserApiError ? caught : new PortalUserApiError(
        `${caught instanceof Error ? caught.message : 'The action could not be confirmed.'} No automatic retry was made. Check the contact before another create attempt; explicit resend can send a duplicate email.`
      ));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const create = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!firstName.trim() || !lastName.trim()) {
      setError(new PortalUserApiError('Enter a first name and last name containing more than spaces.'));
      return;
    }
    if (!roleIds.length) { setRolesError('Select at least one portal role.'); return; }
    if (needsAdminConfirmation && !adminConfirmed) return;
    if (!firstName.trim() || !lastName.trim() || !email.trim() || !companyId) return;
    void execute({ action: 'create', firstName: firstName.trim(), lastName: lastName.trim(), email: email.trim(), companyId, roleIds });
  };

  const reuse = () => {
    if (!canReuse || !existing || !roleIds.length || (needsAdminConfirmation && !adminConfirmed)) return;
    void execute({ action: 'create', firstName: firstName.trim(), lastName: lastName.trim(), email: email.trim(), companyId, roleIds, existingContactId: existing.contactId });
  };

  const reset = () => {
    setFirstName(''); setLastName(''); setEmail(''); setCompanyId('');
    setRoleIds([]); setAdminConfirmed(false); setResult(null); setError(null); setRolesError(null);
  };

  const expired = result && (result.invitation.status === 'expired' ||
    (result.invitation.status === 'pending' && Date.parse(result.invitation.expiresAt) <= Date.now()));
  const redeemed = result?.invitation.status === 'redeemed';

  return (
    <Modal show={show} onHide={busy ? undefined : onHide} size="lg" centered scrollable
      backdrop={busy ? 'static' : true} keyboard={!busy} aria-labelledby="portal-user-title"
      aria-describedby="portal-user-prerequisites" className="portal-user-modal">
      <Modal.Header closeButton={!busy}>
        <Modal.Title as="h2" id="portal-user-title"><UserPlus size={22} aria-hidden="true" /> Add Portal User</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <div id="portal-user-prerequisites" className="portal-user-prerequisites">
          <ShieldCheck size={20} aria-hidden="true" />
          <p>The person needs an accepted Microsoft identity. External guests may need IT onboarding, and a private site also needs separate audience access. This invitation creates no Microsoft account or password.</p>
        </div>
        {error && (
          <InlineMessage tone="error" title="Action needs attention" className="mb-3">
            {error.message}
          </InlineMessage>
        )}
        {openExistingUser && existing && (
          <div className="portal-user-existing mb-3">
            <p>{error?.code === 'registered_contact' ? 'This Contact already has a registered identity.' : 'This invitation has already been redeemed.'} Manage the existing user in the role editor.</p>
            <button type="button" className="urm-save-btn" onClick={() => onOpenRoleEditor(existing)} disabled={busy}>Open existing user</button>
          </div>
        )}
        {result ? (
          <div aria-live="polite">
            <InlineMessage tone={result.emailStatus === 'failed_or_unknown' ? 'warning' : 'success'} title={redeemed ? 'Invitation redeemed' : 'Contact and invitation prepared'} className="mb-3">
              {result.message}
            </InlineMessage>
            <dl className="portal-user-summary">
              <dt>Portal user</dt><dd>{result.contact.fullName} · {result.contact.email}</dd>
              <dt>Company</dt><dd>{result.contact.parentAccountName || (result.contact.parentAccountId ? 'Company assigned' : `${companies.find(company => company.accountId === companyId)?.name || 'Selected company'} (assigned on redemption)`)}</dd>
              <dt>Invitation</dt><dd>{redeemed ? 'Redeemed' : expired ? 'Expired' : 'Pending redemption'}</dd>
              <dt>Expires</dt><dd>{expiryFormatter.format(new Date(result.invitation.expiresAt))} (Malaysia time, UTC+8)</dd>
              <dt>{redeemed ? 'Invitation roles' : 'Roles after redemption'}</dt>
              <dd>{result.invitation.roles.map(role => role.name).join(', ') || 'No invitation roles'}</dd>
            </dl>
            {!redeemed && <p className="portal-user-help">These roles are held on the invitation until redemption. Preparing the Contact does not prove that a Microsoft identity is linked or that site access is available.</p>}
            <InlineMessage tone={result.emailStatus === 'failed_or_unknown' ? 'warning' : 'info'} title="Email status · last confirmed response" className="mb-3">
              {getInvitationMailMessage(result.emailStatus)}
            </InlineMessage>
            {!redeemed && !openExistingUser && (
              <div className="portal-user-result-actions">
                <button type="button" className="urm-save-btn" disabled={busy}
                  onClick={() => void execute({ action: expired ? 'renew' : 'resend', contactId: result.contact.contactId, invitationId: result.invitation.id })}>
                  {busy ? <Loader2 size={16} className="rq-spinner" aria-hidden="true" /> : expired ? <RefreshCw size={16} aria-hidden="true" /> : <Mail size={16} aria-hidden="true" />}
                  {expired ? 'Renew and send invitation' : 'Resend invitation'}
                </button>
                <p className="portal-user-help">{expired ? 'Renew replaces the expired invitation code and sends a new email.' : 'Resend sends the same valid invitation. An earlier email may already have been accepted.'}</p>
              </div>
            )}
          </div>
        ) : (
          <form id="portal-user-form" onSubmit={create}>
            <fieldset disabled={busy} className="portal-user-fields">
              <div className="portal-user-name-grid">
                <TextField id="portal-user-first-name" label="First name" value={firstName} isRequired maxLength={50} autoComplete="given-name" onChange={event => changeProfile(() => setFirstName(event.target.value))} />
                <TextField id="portal-user-last-name" label="Last name" value={lastName} isRequired maxLength={50} autoComplete="family-name" onChange={event => changeProfile(() => setLastName(event.target.value))} />
              </div>
              <TextField id="portal-user-email" label="Microsoft sign-in email" value={email} isRequired type="email" maxLength={100} autoComplete="email" helpText="Use the address that will sign in with Microsoft. The invitation does not verify directory eligibility." onChange={event => changeProfile(() => setEmail(event.target.value))} />
              <SelectField id="portal-user-company" label="Company" value={companyId} isRequired disabled={companiesLoading || Boolean(companiesError)}
                placeholder={companiesLoading ? 'Loading companies…' : 'Select a company'}
                options={companies.map(company => ({ label: company.name, value: company.accountId }))}
                onChange={event => changeProfile(() => setCompanyId(event.target.value))} />
              {companiesError && <InlineMessage tone="error" title="Could not load companies" className="mb-3">{companiesError}</InlineMessage>}
              {companiesError && <button type="button" className="urm-link-btn mb-3" onClick={() => setCompanyRefresh(value => value + 1)}>Reload companies</button>}
              <fieldset className="portal-user-role-fields" aria-describedby="portal-user-role-help">
                <legend>Portal roles <span className="text-danger" aria-hidden="true">*</span></legend>
                <p id="portal-user-role-help" className="portal-user-help">Select roles to apply when the invitation is redeemed. Implicit anonymous and authenticated roles are managed by the platform.</p>
                <div className="portal-user-role-grid">
                  {invitationRoles.map(role => <CheckboxField key={role.id} id={`portal-user-role-${role.id}`} label={role.name} checked={roleIds.includes(role.id)} onChange={() => {
                    setRoleIds(current => current.includes(role.id) ? current.filter(id => id !== role.id) : [...current, role.id]);
                    setAdminConfirmed(false); setRolesError(null);
                  }} />)}
                </div>
                {rolesError && <p role="alert" className="text-danger">{rolesError}</p>}
              </fieldset>
              {needsAdminConfirmation && <CheckboxField id="portal-user-admin-confirm" label="I confirm this person should have Administrator access" isRequired checked={adminConfirmed} onChange={event => setAdminConfirmed(event.target.checked)} helpText="Administrators can manage portal users and privileged configuration." />}
              {error?.code === 'existing_contact' && existing && (
                <div className="portal-user-existing">
                  <h3>Use existing Contact?</h3>
                  <p><strong>{existing.fullName || existing.email}</strong><br />{existing.email}<br />Company: {existing.parentAccountName || 'No company recorded'}</p>
                  <p>{existing.parentAccountId
                    ? 'The existing profile, company and current roles will be preserved. Only the invitation will be prepared.'
                    : `This Contact has no company. Reusing it prepares an invitation that assigns ${companies.find(company => company.accountId === companyId)?.name || 'the selected company'} when redeemed. Its profile and current roles are preserved while the invitation is pending.`}</p>
                  {canReuse ? <button type="button" className="urm-save-btn" onClick={reuse} disabled={!roleIds.length || (needsAdminConfirmation && !adminConfirmed)}>Use existing Contact and invite</button>
                    : <p className="text-danger">The existing company does not match your selection. Reconcile the Contact company before inviting; this action will not change it.</p>}
                </div>
              )}
            </fieldset>
          </form>
        )}
      </Modal.Body>
      <Modal.Footer>
        <button type="button" className="urm-discard-btn" onClick={onHide} disabled={busy}>{result ? 'Close' : 'Cancel'}</button>
        {result ? <>
          <button type="button" className="urm-discard-btn" onClick={reset} disabled={busy}>Add another user</button>
          <button type="button" className="urm-save-btn" onClick={() => onOpenRoleEditor(result.contact)} disabled={busy}>View user roles</button>
        </> : <button type="submit" form="portal-user-form" className="urm-save-btn" disabled={busy || companiesLoading || Boolean(companiesError) || Boolean(needsAdminConfirmation && !adminConfirmed) || error?.code === 'existing_contact' || error?.code === 'registered_contact' || error?.code === 'invitation_redeemed'}>
          {busy ? <Loader2 size={16} className="rq-spinner" aria-hidden="true" /> : <Mail size={16} aria-hidden="true" />}
          {busy ? 'Preparing invitation…' : 'Create and invite'}
        </button>}
      </Modal.Footer>
    </Modal>
  );
}
