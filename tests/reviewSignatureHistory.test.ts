import assert from 'node:assert/strict';
import test from 'node:test';
import { getReviewSignatures, hasCompletedSignatureReview } from '../src/shared/reviewSignatureHistory.ts';
import type { GcpSignature } from '../src/shared/services/signatureService.ts';

const saved = (id: string, overrides: Partial<GcpSignature> = {}): GcpSignature => ({
  id,
  requestId: 'request-a',
  signatoryEmail: 'signer@example.test',
  signatoryContactId: 'contact-a',
  signatoryName: 'Saved Signer',
  signUrl: 'https://example.test/signature.png',
  createdOn: '2026-07-26T02:40:06Z',
  ...overrides,
});

test('groups request-specific saved signatures by their recorded step', () => {
  const prepare = saved('prepare', { section: 'prepare', signatoryName: 'Original Preparer' });
  const confirm = saved('confirm', { section: 'confirm', signatoryName: 'Original Confirmer' });
  const secondConfirm = saved('second-confirm', { section: 'confirm', signUrl: null });
  assert.deepEqual(getReviewSignatures('REQUEST-A', [
    prepare, confirm, secondConfirm,
    saved('other-request', { requestId: 'request-b', section: 'confirm' }),
    saved('other-step', { section: 'hoc' }),
    saved('unverified', { section: null }),
  ]), { prepare: [prepare], confirm: [confirm, secondConfirm], unknown: [] });
});

test('preserves saved legacy signer evidence without assigning a step using the roster', () => {
  const legacy = saved('legacy');
  assert.deepEqual(getReviewSignatures('request-a', [
    legacy, saved('legacy-hoc', { signatoryEmail: 'HOC' }),
  ]), { prepare: [], confirm: [], unknown: [legacy] });
  assert.deepEqual(getReviewSignatures('request-a', []), { prepare: [], confirm: [], unknown: [] });
});

test('completed review includes downstream stages and excludes direct acknowledgement and active review', () => {
  for (const stage of [6, 7, 8, 11, 12]) assert.equal(hasCompletedSignatureReview(stage, null), true);
  for (const stage of [9, 10]) {
    assert.equal(hasCompletedSignatureReview(stage, 1), true);
    assert.equal(hasCompletedSignatureReview(stage, null), false);
  }
  for (const stage of [null, 0, 4, 5, 16, 17]) assert.equal(hasCompletedSignatureReview(stage, 1), false);
});
