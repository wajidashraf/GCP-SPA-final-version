import assert from 'node:assert/strict';
import test from 'node:test';
import { getSlaSetupGuidance, getSlaPublishReadiness } from '../src/components/sla/configurationEditor.ts';
import type { SlaConfiguration } from '../src/types/sla.ts';

const calendar = (status: SlaConfiguration['status'] = 'Draft'): SlaConfiguration => ({
  id: 'calendar', name: 'Approved calendar', configurationType: 'holidays', version: 1, status, etag: 'W/"1"',
  document: { schemaVersion: 1, version: 'calendar', timeZone: 'Asia/Kuala_Lumpur', coverageStart: '2026-01-01', coverageEnd: '2026-12-31', holidays: [], weekendDays: [0, 6], approved: true },
});
const policy = (): SlaConfiguration => ({
  id: 'policy', name: 'Stage policy', configurationType: 'policy', version: 1, status: 'Published', etag: 'W/"2"',
  document: { schemaVersion: 1, version: 'policy', siteId: 'site', category: null, matter: null, calendarVersion: 'calendar', rules: [] },
});
const savedDraft = {
  selected: calendar(), type: 'holidays' as const, dirty: false, stale: false, loading: false,
  saving: false, siteId: 'site', calendarApproved: true, policyCalendarVersion: '',
};

test('setup starts with a calendar until a published calendar revision is available', () => {
  assert.equal(getSlaSetupGuidance([], false).initialEditor, 'holidays');
  assert.equal(getSlaSetupGuidance([calendar(), calendar('Retired')], false).publishedCalendars, 0);
  assert.equal(getSlaSetupGuidance([calendar('Published')], false).initialEditor, 'policy');
});

test('setup reports available published revisions without inferring active clocks or active policy heads', () => {
  const historicalPolicy = { ...policy(), id: 'old-policy', version: 2 };
  const guidance = getSlaSetupGuidance([calendar('Published'), policy(), historicalPolicy], false);
  assert.equal(guidance.publishedCalendars, 1);
  assert.equal(guidance.publishedPolicies, 2);
  assert.equal(guidance.loading, false);
  assert.equal(getSlaSetupGuidance([], true).loading, true);
});

test('a new draft must be saved before publication', () => {
  const readiness = getSlaPublishReadiness({ ...savedDraft, selected: null, dirty: true });
  assert.equal(readiness.canPublish, false);
  assert.equal(readiness.reason, 'new-draft');
});

test('unsaved edits and stale selections cannot publish a previously saved draft', () => {
  const dirty = getSlaPublishReadiness({ ...savedDraft, dirty: true });
  assert.equal(dirty.canPublish, false);
  assert.equal(dirty.reason, 'unsaved-changes');
  const stale = getSlaPublishReadiness({ ...savedDraft, stale: true });
  assert.equal(stale.canPublish, false);
  assert.equal(stale.reason, 'stale-revision');
});

test('published and retired revisions require a new draft rather than republishing', () => {
  for (const status of ['Published', 'Retired'] as const) {
    const readiness = getSlaPublishReadiness({ ...savedDraft, selected: calendar(status) });
    assert.equal(readiness.canPublish, false);
    assert.equal(readiness.reason, 'immutable-revision');
  }
});

test('an unapproved saved calendar must be approved and saved before publication', () => {
  const readiness = getSlaPublishReadiness({ ...savedDraft, calendarApproved: false });
  assert.equal(readiness.canPublish, false);
  assert.equal(readiness.reason, 'calendar-unapproved');
});

test('a policy cannot publish without choosing its calendar revision', () => {
  const readiness = getSlaPublishReadiness({ ...savedDraft, selected: { ...policy(), status: 'Draft' }, type: 'policy' });
  assert.equal(readiness.canPublish, false);
  assert.equal(readiness.reason, 'calendar-required');
});

test('only a saved unchanged draft with its prerequisites can publish', () => {
  assert.equal(getSlaPublishReadiness(savedDraft).canPublish, true);
  assert.equal(getSlaPublishReadiness(savedDraft).reason, 'ready');
  assert.equal(getSlaPublishReadiness({ ...savedDraft, selected: { ...policy(), status: 'Draft' }, type: 'policy', policyCalendarVersion: 'calendar' }).canPublish, true);
});

test('loading, saving and missing site context block publication with a specific reason', () => {
  for (const [patch, reason] of [
    [{ loading: true }, 'loading'], [{ saving: true }, 'saving'], [{ siteId: '' }, 'site-unavailable'],
  ] as const) {
    const readiness = getSlaPublishReadiness({ ...savedDraft, ...patch });
    assert.equal(readiness.canPublish, false);
    assert.equal(readiness.reason, reason);
  }
});
