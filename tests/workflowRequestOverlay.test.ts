import assert from 'node:assert/strict';
import test from 'node:test';
import { overlayWorkflowRequest } from '../src/shared/workflowApi.ts';
import type { GcpRequestEntity } from '../src/types/request.ts';

const id = '11111111-1111-4111-8111-111111111111';
const cached: GcpRequestEntity = {
  gcp_requestid: id, '@odata.etag': 'W/"1"', gcp_requeststatus: 6, gcp_outcome: 4,
  'gcp_outcome@OData.Community.Display.V1.FormattedValue': 'RS',
  gcp_lastupdateddate: '2026-11-01T01:00:00Z', gcp_requesttitle: 'Saved request',
  _gcp_requestorname_value: 'original-owner', gcp_documentsurl: '[{"name":"saved.pdf"}]',
  gcp_reviewconclusioncode1a: false, gcp_acceptancedate: null,
};
const fresh = (): GcpRequestEntity => ({
  gcp_requestid: id, '@odata.etag': 'W/"2"', gcp_requeststatus: 9, gcp_outcome: 2,
  gcp_lastupdateddate: null, gcp_reviewconclusioncode1a: true, gcp_acceptancedate: '2026-11-02',
});

test('fresh acceptance state replaces stale editable workflow fields while preserving loaded request identity and documents', () => {
  const combined = overlayWorkflowRequest(cached, fresh());
  assert.equal(combined.gcp_requeststatus, 9);
  assert.equal(combined.gcp_lastupdateddate, null);
  assert.equal(combined.gcp_reviewconclusioncode1a, true);
  assert.equal(combined.gcp_acceptancedate, '2026-11-02');
  assert.equal(combined['@odata.etag'], 'W/"2"');
  assert.equal(combined._gcp_requestorname_value, 'original-owner');
  assert.equal(combined.gcp_documentsurl, cached.gcp_documentsurl);
  assert.equal(cached.gcp_requeststatus, 6);
});

test('fresh null values cannot fall back to cached outcome labels or old letter evidence', () => {
  const combined = overlayWorkflowRequest({ ...cached, gcp_acklettertextcontent: 'Old letter' }, {
    ...fresh(), gcp_outcome: null, gcp_acklettertextcontent: null,
  });
  assert.equal(combined.gcp_outcome, null);
  assert.equal(combined['gcp_outcome@OData.Community.Display.V1.FormattedValue'], undefined);
  assert.equal(combined.gcp_acklettertextcontent, null);
});

test('missing, unrelated or unsupported fresh workflow state fails instead of enabling stale actions', () => {
  for (const snapshot of [
    {}, { ...fresh(), gcp_requestid: 'another-request' }, { ...fresh(), '@odata.etag': undefined },
    { ...fresh(), gcp_requeststatus: 999 }, { ...fresh(), gcp_outcome: undefined },
  ]) assert.throws(() => overlayWorkflowRequest(cached, snapshot as GcpRequestEntity), /could not be verified/);
});
