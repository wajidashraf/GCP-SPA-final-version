import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, ArrowRight, CalendarDays, Check, Clock3, Copy, Plus, RefreshCw, Save, Send, Trash2 } from 'lucide-react';
import { InlineMessage } from '../components/ui';
import { CheckboxField, DateField, NumberField, SelectField, TextField } from '../forms';
import { matterChoices } from '../data/matterChoices';
import { requestCategoryChoices } from '../data/requestChoices';
import { parseChoiceValue, toSelectOptions } from '../data/types';
import { listSlaConfigurations, saveSlaConfiguration } from '../shared/slaApi';
import { slaStages } from '../types/sla';
import type { SlaCalendar, SlaConfiguration, SlaPolicy, SlaRule, SlaStepKey } from '../types/sla';
import { configurationSaveIdentity, getSlaPublishReadiness, getSlaSetupGuidance, getSlaStageApplicability, getUnavailableEnabledSlaRules, isConfigurationSelectionStale, pinConfigurationRevision } from '../components/sla/configurationEditor';
import SlaConfigurationBrowser from '../components/sla/SlaConfigurationBrowser';
import { formatSlaRuleDuration } from '../components/sla/configurationBrowser';
import '../styles/sla.css';

const emptyPolicy = (siteId: string): SlaPolicy => ({
  schemaVersion: 1, version: '', siteId, category: null, matter: null, calendarVersion: '',
  rules: slaStages.map(stage => ({ stepKey: stage.key, enabled: false, duration: { amount: 0, unit: 'hours', basis: 'business' }, reminder: { enabled: false, hoursBeforeDue: 0 }, breachEmail: false })),
});
const emptyCalendar = (): SlaCalendar => ({
  schemaVersion: 1, version: '', timeZone: 'Asia/Kuala_Lumpur', coverageStart: '', coverageEnd: '',
  holidays: [], weekendDays: [0, 6], approved: false,
});
const allScopes = { value: 'all', label: 'All' };
const durationUnits = [{ value: 'hours', label: 'Business hours' }, { value: 'days', label: 'Business days' }];

export default function SlaManagement() {
  const [records, setRecords] = useState<SlaConfiguration[]>([]);
  const [siteId, setSiteId] = useState('');
  const [selected, setSelected] = useState<SlaConfiguration | null>(null);
  const [type, setType] = useState<'policy' | 'holidays'>('holidays');
  const initialEditorChosen = useRef(false);
  const editorHeadingRef = useRef<HTMLHeadingElement>(null);
  const browserRef = useRef<HTMLDivElement>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [name, setName] = useState('');
  const [policy, setPolicy] = useState<SlaPolicy>(() => emptyPolicy(''));
  const [calendar, setCalendar] = useState<SlaCalendar>(emptyCalendar);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const immutable = !!selected && selected.status !== 'Draft';
  const staleSelection = isConfigurationSelectionStale(selected, records);
  const blocked = immutable || staleSelection || saving || loading || !siteId;
  const publishedCalendars = useMemo(() => records.filter(record => record.configurationType === 'holidays' && record.status === 'Published'), [records]);
  const guidance = getSlaSetupGuidance(records, loading);
  const readiness = getSlaPublishReadiness({ selected, type, dirty, stale: staleSelection, loading, saving, siteId, calendarApproved: calendar.approved, policyCalendarVersion: policy.calendarVersion });
  const applicability = getSlaStageApplicability(policy);
  const unavailableRules = getUnavailableEnabledSlaRules(policy);
  const supportedKeys = [...applicability.normal, ...applicability.conditional];
  const enabledStages = policy.rules.filter(rule => rule.enabled && supportedKeys.includes(rule.stepKey)).length;
  const scopeIssue = applicability.invalidScope ? 'Choose a category and matter that belong to the same request family.'
    : unavailableRules.length ? 'Some enabled stages are unavailable for this scope. Turn them off before saving or publishing.' : '';
  const policyScopeBlocked = type === 'policy' && Boolean(scopeIssue);
  const policyCalendar = publishedCalendars.find(record => record.document.version === policy.calendarVersion);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await listSlaConfigurations();
      setRecords(result.records);
      setSiteId(result.siteId);
      setPolicy(previous => ({ ...previous, siteId: result.siteId }));
      if (!initialEditorChosen.current) {
        setType(getSlaSetupGuidance(result.records, false).initialEditor);
        initialEditorChosen.current = true;
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'SLA configuration is unavailable.');
    } finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (editorOpen) editorHeadingRef.current?.focus();
  }, [editorOpen]);

  const openRecord = (record: SlaConfiguration, asNew = false) => {
    setEditorOpen(true);
    initialEditorChosen.current = true;
    setSelected(asNew ? null : pinConfigurationRevision(record));
    setName(record.name);
    setType(record.configurationType);
    if (record.configurationType === 'policy') setPolicy(structuredClone({ ...record.document, ...(asNew ? { version: '' } : {}) }));
    else setCalendar(structuredClone({ ...record.document, ...(asNew ? { version: '', approved: false } : {}) }));
    setDirty(asNew);
    setError(null);
    setMessage(null);
  };
  const create = (nextType: 'policy' | 'holidays') => {
    setEditorOpen(true);
    initialEditorChosen.current = true;
    setSelected(null); setType(nextType); setName(''); setDirty(true); setMessage(null); setError(null);
    if (nextType === 'policy') setPolicy(emptyPolicy(siteId)); else setCalendar(emptyCalendar());
  };
  const closeEditor = () => {
    if (dirty && !window.confirm('Discard unsaved configuration changes and return to the saved revisions?')) return;
    setEditorOpen(false);
    setDirty(false);
    setError(null);
    requestAnimationFrame(() => browserRef.current?.focus());
  };
  const patchPolicy = (patch: Partial<SlaPolicy>) => { setPolicy(previous => ({ ...previous, ...patch })); setDirty(true); };
  const patchCalendar = (patch: Partial<SlaCalendar>) => { setCalendar(previous => ({ ...previous, ...patch })); setDirty(true); };
  const patchRule = (index: number, patch: Partial<SlaRule>) => patchPolicy({ rules: policy.rules.map((rule, i) => i === index ? { ...rule, ...patch } : rule) });
  const validation = (): string | null => {
    if (!name.trim()) return 'Enter a configuration name.';
    if (type === 'policy') {
      if (scopeIssue) return scopeIssue;
      if (!policy.calendarVersion) return 'Choose a published holiday calendar. Publish an approved calendar first if none is available.';
      for (const rule of policy.rules) {
        if (!rule.enabled) continue;
        const label = slaStages.find(stage => stage.key === rule.stepKey)?.label ?? rule.stepKey;
        if (!Number.isFinite(rule.duration.amount) || rule.duration.amount <= 0 || (rule.duration.unit === 'days' && !Number.isInteger(rule.duration.amount))) return `${label}: enter a positive duration; business days must be whole numbers.`;
        if (rule.reminder.enabled && (!Number.isFinite(rule.reminder.hoursBeforeDue) || rule.reminder.hoursBeforeDue <= 0)) return `${label}: enter positive business hours for the reminder offset.`;
      }
    } else {
      if (!calendar.coverageStart || !calendar.coverageEnd || calendar.coverageEnd < calendar.coverageStart) return 'Enter a valid holiday calendar coverage period.';
      if (calendar.holidays.some(holiday => !holiday.date || !holiday.name.trim() || holiday.date < calendar.coverageStart || holiday.date > calendar.coverageEnd)) return 'Every holiday needs a name and a date inside the coverage period.';
      if (new Set(calendar.holidays.map(holiday => holiday.date)).size !== calendar.holidays.length) return 'Use one holiday entry per date.';
    }
    return null;
  };
  const save = async (action: 'save-draft' | 'publish') => {
    const invalid = validation();
    if (invalid) { setError(invalid); return; }
    if (action === 'publish' && type === 'holidays' && !calendar.approved) { setError('Confirm that the calendar contains the approved national actual and observed holiday dates before publishing.'); return; }
    setSaving(true); setError(null); setMessage(null);
    try {
      const common = { action, name: name.trim(), ...configurationSaveIdentity(selected) };
      const result = await saveSlaConfiguration(type === 'policy'
        ? { ...common, configurationType: 'policy', document: policy }
        : { ...common, configurationType: 'holidays', document: { ...calendar, siteId } });
      setRecords(previous => [result.record, ...previous.filter(record => record.id !== result.record.id)]);
      openRecord(result.record);
      setMessage(action === 'publish' ? 'Published. Future SLA stages use this revision. Existing deadlines retain their saved versions.' : 'Draft saved. Review the settings, then publish when ready.');
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'The configuration could not be saved. Reload revisions before retrying.'); }
    finally { setSaving(false); }
  };

  const renderStage = (key: SlaStepKey) => {
    const stage = slaStages.find(item => item.key === key)!;
    const index = policy.rules.findIndex(rule => rule.stepKey === stage.key);
    const rule = policy.rules[index];
    if (!rule) return <section key={stage.key} className="sla-stage" aria-label={stage.label}><h3>{stage.label}</h3><p className="sla-stage-summary">Tracking off · Not configured in this revision</p></section>;
    return <section key={stage.key} className={`sla-stage ${rule.enabled ? 'is-enabled' : ''}`} aria-label={stage.label}>
      <div className="sla-stage-title"><div><h3>{stage.label}</h3><p className="sla-stage-summary">{rule.enabled ? `${rule.duration.amount > 0 ? formatSlaRuleDuration(rule.duration) : 'Set a duration'} · ${rule.reminder.enabled ? 'Reminder on' : 'No reminder'} · ${rule.breachEmail ? 'Breach email on' : 'No breach email'}` : 'Tracking off'}</p></div><CheckboxField label={`Track ${stage.label.toLowerCase()}`} checked={rule.enabled} onChange={event => patchRule(index, { enabled: event.target.checked })} /></div>
      {rule.enabled ? <div className="sla-stage-settings"><p className="sla-note">{stage.help}</p>
      <div className="sla-field-grid">
        <NumberField label={`${stage.label} duration`} value={rule.duration.amount || ''} min={rule.duration.unit === 'days' ? 1 : 0.01} step={rule.duration.unit === 'days' ? 1 : 'any'} isRequired={rule.enabled} onChange={event => patchRule(index, { duration: { ...rule.duration, amount: Number(event.target.value) } })} />
        <SelectField label={`${stage.label} duration unit`} value={rule.duration.unit} options={durationUnits} onChange={event => patchRule(index, { duration: { ...rule.duration, unit: event.target.value as 'hours' | 'days' } })} />
      </div><div className="sla-field-grid">
        <CheckboxField label="Send one reminder" checked={rule.reminder.enabled} onChange={event => patchRule(index, { reminder: { ...rule.reminder, enabled: event.target.checked } })} />
        <CheckboxField label="Send one breach email" checked={rule.breachEmail} onChange={event => patchRule(index, { breachEmail: event.target.checked })} />
      </div>{rule.reminder.enabled ? <div className="sla-reminder-offset"><NumberField label={`${stage.label} reminder before due (business hours)`} value={rule.reminder.hoursBeforeDue || ''} min={0.01} step="any" onChange={event => patchRule(index, { reminder: { ...rule.reminder, hoursBeforeDue: Number(event.target.value) } })} /></div> : null}</div> : null}
    </section>;
  };

  return <section className="section sla-management"><div className="container">
    <Link className="rd-back-link" to="/admin"><ArrowLeft size={16} aria-hidden="true" /> Back to admin</Link>
    <div className="rq-header"><div className="rq-header-top"><Clock3 size={22} aria-hidden="true" /><h1 className="rq-title">SLA configuration</h1></div>
      <p className="rq-subtitle">Set independent stage deadlines and publish the approved Malaysia holiday calendar.</p>
    </div>
    {error ? <InlineMessage tone="error" title="SLA configuration needs attention">{error}</InlineMessage> : null}
    {message ? <InlineMessage tone="info" title="Configuration updated">{message}</InlineMessage> : null}
    {staleSelection ? <InlineMessage tone="warning" title="This revision changed">Select the revision again to load its latest saved settings before editing or publishing.</InlineMessage> : null}
    <nav className="sla-setup" aria-label="SLA setup guide">
      <ol>
        <li className={guidance.publishedCalendars ? 'is-available' : ''}>
          <span className="sla-setup-number" aria-hidden="true">{guidance.publishedCalendars ? <Check size={17} /> : '1'}</span>
          <div><strong>Holiday calendar</strong><span>{loading ? 'Loading revisions…' : guidance.publishedCalendars ? `${guidance.publishedCalendars} published ${guidance.publishedCalendars === 1 ? 'revision' : 'revisions'} available` : 'Publish an approved calendar first'}</span></div>
          <ArrowRight className="sla-setup-arrow" size={18} aria-hidden="true" />
        </li>
        <li className={guidance.publishedPolicies ? 'is-available' : ''}>
          <span className="sla-setup-number" aria-hidden="true">{guidance.publishedPolicies ? <Check size={17} /> : '2'}</span>
          <div><strong>Stage policy</strong><span>{loading ? 'Loading revisions…' : guidance.publishedPolicies ? `${guidance.publishedPolicies} published ${guidance.publishedPolicies === 1 ? 'revision' : 'revisions'} available` : 'Choose scope, calendar and stages'}</span></div>
          <ArrowRight className="sla-setup-arrow" size={18} aria-hidden="true" />
        </li>
        <li><span className="sla-setup-number" aria-hidden="true">3</span><div><strong>Save &amp; publish</strong><span>{readiness.canPublish ? 'Selected draft ready to publish' : 'Save a draft, then publish it'}</span></div></li>
      </ol>
      <p>Published counts include historical revisions. They do not show which policies or request clocks are currently active.</p>
    </nav>
    {!editorOpen && !loading && !guidance.publishedCalendars ? <div className="sla-setup-prompt">
      <CalendarDays size={24} aria-hidden="true" /><div><h2>Start with the Malaysia holiday calendar</h2><p>Enter the approved coverage period and national holiday dates, save the draft, then publish it. You can review or prepare a policy while the calendar is being set up.</p></div>
      <button type="button" className="btn btn-primary" disabled={saving || !siteId} aria-controls="sla-configuration-editor" onClick={() => create('holidays')}>Set up holiday calendar <ArrowRight size={16} aria-hidden="true" /></button>
    </div> : null}
    <div ref={browserRef} tabIndex={-1} hidden={editorOpen}>
      <SlaConfigurationBrowser records={records} loading={loading} disabled={saving || loading || !siteId} onCreate={create} onOpen={openRecord} onRefresh={() => void load()} />
    </div>
    <div className="sla-editor-view" hidden={!editorOpen}>
      <div className="sla-editor" id="sla-configuration-editor">
        <div className="sla-editor-navigation"><button type="button" className="sla-browser-button" disabled={saving} onClick={closeEditor}><ArrowLeft size={15} aria-hidden="true" /> Back to configurations</button><button type="button" className="sla-browser-button" disabled={saving || loading} onClick={() => void load()}><RefreshCw size={15} aria-hidden="true" /> Refresh revisions</button></div>
        <div className="sla-section-heading"><h2 ref={editorHeadingRef} tabIndex={-1}>{type === 'policy' ? 'Stage policy' : 'Malaysia holiday calendar'}</h2>{selected ? <span className="sla-status sla-status-muted">Revision {selected.version} · {selected.status}</span> : <span className="sla-status sla-status-muted">New draft</span>}</div>
        {immutable ? <div className="sla-readonly"><p>This revision is preserved for its existing deadlines.</p><button type="button" className="vd-btn-secondary" disabled={saving} onClick={() => openRecord(selected!, true)}><Copy size={15} aria-hidden="true" /> Create new draft from this revision</button></div> : null}
        <div className="sla-calendar-note"><CalendarDays size={19} aria-hidden="true" /><div><strong>Malaysia · MYT (UTC+8)</strong><p>Saturday, Sunday and approved national actual and observed holidays do not count.</p>
          {type === 'policy' ? <p>{policyCalendar ? `Calendar: ${policyCalendar.name} · Revision ${policyCalendar.version}` : 'Choose a published calendar below to set the holiday dates.'}</p> : <p>{calendar.holidays.length} holiday {calendar.holidays.length === 1 ? 'date' : 'dates'} entered · {calendar.approved ? 'Approval confirmed' : 'Approval confirmation needed'}. No dates are prefilled.</p>}
          <details className="sla-counting-details"><summary>How business time is counted</summary><p>Business hours count all 24 hours on an eligible date, rather than office opening hours. A business day advances to the same Malaysia local time on the next eligible date.</p></details>
        </div></div>
        <fieldset disabled={blocked} className="sla-fieldset">
          <TextField label="Configuration name" value={name} isRequired onChange={event => { setName(event.target.value); setDirty(true); }} />
          {type === 'policy' ? <>
            <h3 className="sla-subheading">Policy scope &amp; calendar</h3><p className="sla-note">Choose the requests this policy covers and the published holiday calendar for future stages.</p>
            <div className="sla-field-grid">
              <SelectField label="Category" value={policy.category == null ? 'all' : String(policy.category)} options={[allScopes, ...toSelectOptions(requestCategoryChoices)]} onChange={event => patchPolicy({ category: parseChoiceValue(requestCategoryChoices, event.target.value) ?? null })} />
              <SelectField label="Matter" value={policy.matter == null ? 'all' : String(policy.matter)} options={[allScopes, ...toSelectOptions(matterChoices)]} onChange={event => patchPolicy({ matter: parseChoiceValue(matterChoices, event.target.value) ?? null })} />
              <SelectField label="Published holiday calendar" value={policy.calendarVersion} options={publishedCalendars.map(record => ({ value: record.document.version, label: `${record.name} · Revision ${record.version}` }))} isRequired onChange={event => patchPolicy({ calendarVersion: event.target.value })} helpText="Future stages freeze this calendar revision with their deadline." />
            </div>
            {!publishedCalendars.length ? <p className="sla-note">Publish an approved holiday calendar before saving a policy.</p> : null}
            <div className="sla-stage-overview"><h3 className="sla-subheading">Stage deadlines</h3><span>{enabledStages} of {supportedKeys.length} supported stages tracked</span></div>
            <p className="sla-note">Only stages reachable by the selected request types are shown. Broad policies cover the union of their routes; each request starts only its actual next stage. Turn on only the stages you want to track. Turning tracking off keeps the approval or signature required by the existing workflow. Prepare and Confirm have independent clocks for each assigned person.</p>
            {scopeIssue ? <div className="sla-scope-warning" role="alert"><p>{scopeIssue}</p>
              {unavailableRules.length ? <><p>{unavailableRules.map(rule => slaStages.find(stage => stage.key === rule.stepKey)?.label ?? rule.stepKey).join(', ')}</p>
                <button type="button" className="vd-btn-secondary" onClick={() => patchPolicy({ rules: policy.rules.map(rule => unavailableRules.includes(rule) ? { ...rule, enabled: false } : rule) })}>Turn off unavailable stage tracking</button></> : null}
            </div> : null}
            <h4 className="sla-route-heading">Normal route</h4>
            <div className="sla-stage-list">{applicability.normal.map(renderStage)}</div>
            {applicability.conditional.length ? <details className="sla-conditional-stages" key={`${policy.category}:${policy.matter}`}>
              <summary>Conditional correction stages ({applicability.conditional.length}): {policy.rules.filter(rule => rule.enabled && applicability.conditional.includes(rule.stepKey)).length} tracked</summary>
              <p className="sla-note">These stages apply only if the request is returned for resubmission (RS). The existing route sends successful corrections to Reviewer re-review. A Code 1 decision can then open signatures, HOC acceptance and the relevant letter. No deadline or email starts for a skipped stage.</p>
              <div className="sla-stage-list">{applicability.conditional.map(renderStage)}</div>
            </details> : null}
          </> : <>
            <p className="sla-note">Enter only approved Malaysia national actual and observed holiday dates for the full coverage period.</p>
            <div className="sla-field-grid"><DateField label="Coverage starts" value={calendar.coverageStart} isRequired onChange={event => patchCalendar({ coverageStart: event.target.value, approved: false })} /><DateField label="Coverage ends" value={calendar.coverageEnd} min={calendar.coverageStart} isRequired onChange={event => patchCalendar({ coverageEnd: event.target.value, approved: false })} /></div>
            <h3 className="sla-subheading">National holidays</h3>
            {!calendar.holidays.length ? <p className="sla-note">No dates entered. An empty list does not establish that the coverage period has no holidays.</p> : null}
            {calendar.holidays.map((holiday, index) => <div key={index} className="sla-holiday-row">
              <DateField label={`Holiday ${index + 1} date`} value={holiday.date} min={calendar.coverageStart} max={calendar.coverageEnd} isRequired onChange={event => patchCalendar({ approved: false, holidays: calendar.holidays.map((row, i) => i === index ? { ...row, date: event.target.value } : row) })} />
              <TextField label={`Holiday ${index + 1} name`} value={holiday.name} isRequired onChange={event => patchCalendar({ approved: false, holidays: calendar.holidays.map((row, i) => i === index ? { ...row, name: event.target.value } : row) })} />
              <button type="button" className="vd-btn-secondary sla-remove-holiday" aria-label={`Remove holiday ${index + 1}${holiday.name ? `: ${holiday.name}` : ''}`} onClick={() => patchCalendar({ approved: false, holidays: calendar.holidays.filter((_, i) => i !== index) })}><Trash2 size={16} aria-hidden="true" /></button>
            </div>)}
            <button type="button" className="vd-btn-secondary mb-3" onClick={() => patchCalendar({ approved: false, holidays: [...calendar.holidays, { date: '', name: '' }] })}><Plus size={15} aria-hidden="true" /> Add holiday</button>
            <CheckboxField label="I confirm this calendar is approved for the full coverage period" checked={calendar.approved} onChange={event => patchCalendar({ approved: event.target.checked })} helpText="Confirm the national actual and observed dates against the approved central calendar before publication." />
          </>}
        </fieldset>
        <div className="sla-save-bar"><div className="sla-save-actions"><button type="button" className="vd-btn-secondary" disabled={blocked || policyScopeBlocked} onClick={() => void save('save-draft')}><Save size={15} aria-hidden="true" /> {saving ? 'Saving…' : 'Save draft'}</button>
          <button type="button" className="btn btn-primary" disabled={!readiness.canPublish || policyScopeBlocked} aria-describedby="sla-publish-guidance" onClick={() => void save('publish')}><Send size={15} aria-hidden="true" /> Publish saved draft</button></div>
          <p id="sla-publish-guidance" className={`sla-publish-guidance ${readiness.canPublish && !policyScopeBlocked ? 'is-ready' : ''}`} role="status">{readiness.canPublish && !policyScopeBlocked ? <Check size={16} aria-hidden="true" /> : null}{policyScopeBlocked ? scopeIssue : readiness.message}</p>
          <p className="sla-note">Publication applies to future stages. Existing deadlines stay unchanged.</p>
        </div>
      </div>
    </div>
  </div></section>;
}
