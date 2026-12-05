import assert from 'node:assert/strict';
import test from 'node:test';
import { configurationSaveIdentity, isConfigurationSelectionStale, pinConfigurationRevision } from '../src/components/sla/configurationEditor.ts';
import type { SlaConfiguration } from '../src/types/sla.ts';

const original = (): SlaConfiguration => ({
  id: 'policy-one', name: 'Policy', configurationType: 'policy', version: 1, status: 'Draft', etag: 'W/"1"',
  document: { schemaVersion: 1, version: 'policy-one', siteId: 'site', category: null, matter: null, calendarVersion: 'calendar-one', rules: [{ stepKey: 'verifier_approval', enabled: true, duration: { amount: 8, unit: 'hours', basis: 'business' }, reminder: { enabled: false, hoursBeforeDue: 0 }, breachEmail: false }] },
});

test('reloading a changed revision cannot upgrade the save precondition for an older editor document', () => {
  const selected = pinConfigurationRevision(original());
  const refreshed = original();
  refreshed.etag = 'W/"2"';
  if (refreshed.configurationType === 'policy') refreshed.document.rules[0].duration.amount = 16;
  const records = [refreshed];
  assert.equal(isConfigurationSelectionStale(selected, records), true);
  const save = configurationSaveIdentity(selected);
  assert.equal(save.expectedVersion, 'W/"1"');
  // A conditional server write rejects stale content even if the revision list
  // was reloaded immediately before publishing.
  const conditionalWrite = () => { if (save.expectedVersion !== refreshed.etag) throw Object.assign(new Error('Version conflict'), { status: 412 }); };
  assert.throws(conditionalWrite, { status: 412 });
});

test('selected content and ETag stay paired when a fetched record object changes', () => {
  const fetched = original();
  const selected = pinConfigurationRevision(fetched);
  fetched.etag = 'W/"2"';
  if (fetched.configurationType === 'policy') fetched.document.rules[0].duration.amount = 24;
  assert.equal(configurationSaveIdentity(selected).expectedVersion, 'W/"1"');
  assert.equal(selected.configurationType === 'policy' && selected.document.rules[0].duration.amount, 8);
});

test('reselecting a fresh revision updates content and precondition together; new drafts carry no old identity', () => {
  const refreshed = original(); refreshed.etag = 'W/"2"';
  const selected = pinConfigurationRevision(refreshed);
  assert.equal(isConfigurationSelectionStale(selected, [refreshed]), false);
  assert.equal(isConfigurationSelectionStale(selected, []), true);
  assert.deepEqual(configurationSaveIdentity(selected), { id: 'policy-one', expectedVersion: 'W/"2"' });
  assert.deepEqual(configurationSaveIdentity(null), {});
});
