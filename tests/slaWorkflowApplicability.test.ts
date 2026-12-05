import assert from 'node:assert/strict';
import test from 'node:test';
import { getSlaStageApplicability, getUnavailableEnabledSlaRules } from '../src/components/sla/configurationEditor.ts';
import { matterChoices } from '../src/data/matterChoices.ts';
import { slaStages, type SlaRule } from '../src/types/sla.ts';

test('CAA shows verifier as its normal stage and preserves only reachable RS stages as conditional', () => {
  const result = getSlaStageApplicability({ category: 2, matter: 5 });
  assert.deepEqual(result.normal, ['verifier_approval']);
  assert.deepEqual(result.conditional, ['requester_resubmission', 'reviewer_rereview', 'prepare_signature', 'confirm_signature', 'hoc_acceptance', 'endorsement']);
  assert.equal(result.invalidScope, false);
});

test('RTP follows the same correction exception while CPR is verifier-only', () => {
  assert.deepEqual(getSlaStageApplicability({ category: null, matter: 1 }).normal, ['verifier_approval']);
  assert.deepEqual(getSlaStageApplicability({ category: 1, matter: 12 }).conditional, []);
  assert.deepEqual(getSlaStageApplicability({ category: 1, matter: 12 }).normal, ['verifier_approval']);
});

test('PBL exposes its endorsement route and separates correction from first review', () => {
  const result = getSlaStageApplicability({ category: null, matter: 2 });
  assert.deepEqual(result.normal, ['verifier_approval', 'engagement_booking', 'reviewer_approval', 'prepare_signature', 'confirm_signature', 'hoc_acceptance', 'endorsement']);
  assert.deepEqual(result.conditional, ['requester_resubmission', 'reviewer_rereview']);
});

test('every direct GCP matter shows direct acknowledgement with conditional signatures and no booking', () => {
  for (const matter of [10, 11, 13, 14]) {
    const result = getSlaStageApplicability({ category: 1, matter });
    assert.deepEqual(result.normal, ['verifier_approval', 'acknowledgement']);
    assert.deepEqual(result.conditional, ['requester_resubmission', 'reviewer_rereview', 'prepare_signature', 'confirm_signature', 'hoc_acceptance']);
  }
});

test('all-type policies use a deduplicated union; category scopes exclude the other letter route', () => {
  const all = getSlaStageApplicability({ category: null, matter: null });
  assert.deepEqual(new Set([...all.normal, ...all.conditional]), new Set(slaStages.map(stage => stage.key)));
  const gcp = getSlaStageApplicability({ category: 1, matter: null });
  assert.deepEqual(gcp.normal, ['verifier_approval', 'acknowledgement']);
  assert.equal([...gcp.normal, ...gcp.conditional].includes('endorsement'), false);
  const gcpc = getSlaStageApplicability({ category: 2, matter: null });
  assert.equal([...gcpc.normal, ...gcpc.conditional].includes('acknowledgement'), false);
});

test('all canonical matters resolve and invalid or contradictory scopes fail closed', () => {
  for (const matter of matterChoices) {
    assert.equal(getSlaStageApplicability({ category: null, matter: matter.value }).invalidScope, false);
  }
  for (const scope of [{ category: 1, matter: 5 }, { category: 999, matter: null }, { category: null, matter: 999 }]) {
    const result = getSlaStageApplicability(scope);
    assert.equal(result.invalidScope, true);
    assert.deepEqual([...result.normal, ...result.conditional], []);
  }
});

test('scope changes identify enabled unreachable rules without mutating their saved values', () => {
  const rules: SlaRule[] = slaStages.map(stage => ({ stepKey: stage.key, enabled: true, duration: { amount: 1, unit: 'days', basis: 'business' }, reminder: { enabled: false, hoursBeforeDue: 2 }, breachEmail: true }));
  const snapshot = structuredClone(rules);
  const unavailable = getUnavailableEnabledSlaRules({ category: 2, matter: 5, rules });
  assert.deepEqual(unavailable.map(rule => rule.stepKey), ['engagement_booking', 'reviewer_approval', 'acknowledgement']);
  assert.deepEqual(rules, snapshot);
  assert.deepEqual(getUnavailableEnabledSlaRules({ category: 2, matter: 5, rules: rules.map(rule => ({ ...rule, enabled: !unavailable.includes(rule) })) }), []);
});
