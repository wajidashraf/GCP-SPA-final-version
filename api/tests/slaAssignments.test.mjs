import assert from 'node:assert/strict';
import test from 'node:test';
const module = await import('../dist/src/sla/assignmentResolver.js').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND') return {};
  throw error;
});
const person = number => ({ contactId: `00000000-0000-0000-0000-${String(number).padStart(12, '0')}` });
const context = {
  requester: person(1), verifiers: [person(2), person(3)],
  reviewers: [person(4), person(5)], prepared: [person(6)],
  confirmed: [person(7), person(8)], hocs: [person(9)], endorsers: [person(10)],
};
const resolve = (key, patch = {}) => {
  assert.equal(typeof module.resolveSlaResponsibility, 'function');
  return module.resolveSlaResponsibility(key, { ...context, ...patch });
};
test('verification uses all current site verifier members, not selected reviewer attendees', () => {
  assert.deepEqual(resolve('verifier_approval', { slotReviewerIds: [person(4).contactId] }), [person(2), person(3)]);
});
test('review deadline recipients are the currently eligible selected slot reviewers', () => {
  assert.deepEqual(resolve('reviewer_approval', { slotReviewerIds: [person(5).contactId] }), [person(5)]);
});
test('a selected reviewer who lost the role is not replaced by an unrelated role broadcast', () => {
  assert.deepEqual(resolve('reviewer_approval', { slotReviewerIds: [person(99).contactId] }), []);
});
test('an unassigned slot uses the approved shared reviewer responsibility pool', () => {
  assert.deepEqual(resolve('reviewer_rereview', { slotReviewerIds: null }), [person(4), person(5)]);
  assert.deepEqual(resolve('reviewer_rereview', { slotReviewerIds: [] }), []);
});
test('prepared and confirmed people remain independent responsibilities', () => {
  assert.deepEqual(resolve('prepare_signature'), [person(6)]);
  assert.deepEqual(resolve('confirm_signature'), [person(7), person(8)]);
  assert.deepEqual(resolve('requester_resubmission'), [person(1)]);
});
test('duplicate contacts normalize to one responsibility without mutating current assignments', () => {
  const contacts = [person(4), person(4), person(5)];
  assert.deepEqual(resolve('reviewer_approval', { reviewers: contacts }), [person(4), person(5)]);
  assert.equal(contacts.length, 3);
});
