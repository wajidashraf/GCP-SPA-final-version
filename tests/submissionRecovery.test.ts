import assert from 'node:assert/strict';
import test from 'node:test';
import { createSubmissionRunner, hasPendingSubmissionFinalization } from '../src/shared/workflowApi.ts';

const input = { requestorEmail: 'owner@example.com', companyId: 'company', categoryValue: 2, matterValue: 2, title: 'A request' };

test('an unchanged retry after uncertain finalization never repeats parent, child or bidder creation', async () => {
  const writes: string[] = [];
  let finalizations = 0;
  const submit = createSubmissionRunner(async (_input: typeof input, _options: object, progress) => {
    writes.push('parent'); progress.parentSaved('request-one');
    writes.push('child', 'bidder-one', 'bidder-two');
    return { requestId: 'request-one', childId: 'child-one', bidderIds: ['one', 'two'] };
  }, async requestId => {
    assert.equal(requestId, 'request-one');
    assert.deepEqual(writes, ['parent', 'child', 'bidder-one', 'bidder-two']);
    if (++finalizations === 1) throw new Error('Response lost');
  });
  await assert.rejects(submit(input, {}), /request-one.*confirmation is pending/);
  assert.equal(hasPendingSubmissionFinalization('request-one'), true);
  const result = await submit({ ...input }, {});
  assert.deepEqual(result, { requestId: 'request-one', childId: 'child-one', bidderIds: ['one', 'two'] });
  assert.equal(finalizations, 2);
  assert.equal(hasPendingSubmissionFinalization('request-one'), false);
  assert.deepEqual(writes, ['parent', 'child', 'bidder-one', 'bidder-two']);
});

test('regenerated document observation time does not change an unchanged submission retry', async () => {
  let writes = 0;
  let finalizations = 0;
  const submit = createSubmissionRunner(async (_input: typeof input, _options: { documents: Array<{ field: null; name: string; url: string; id: string; uploadedAt: string }> }, progress) => {
    writes++; progress.parentSaved('with-document'); return { requestId: 'with-document' };
  }, async () => { if (++finalizations === 1) throw new Error('Response interrupted'); });
  const document = { field: null, name: 'attachment.pdf', url: 'https://example.sharepoint.com/document.pdf', id: 'file-one', uploadedAt: '2026-11-02T01:00:00Z' };
  await assert.rejects(submit(input, { documents: [document] }));
  await submit(input, { documents: [{ ...document, uploadedAt: '2026-11-02T01:01:00Z' }] });
  assert.equal(writes, 1);
  assert.equal(finalizations, 2);
});

test('partial associated writes retain the parent ID and require repair without replaying POSTs', async () => {
  let writes = 0;
  let finalizations = 0;
  const submit = createSubmissionRunner(async (_input: typeof input, _options: object, progress): Promise<{ requestId: string }> => {
    writes++; progress.parentSaved('partial-request'); throw new Error('Second bidder failed');
  }, async () => { finalizations++; });
  for (let retry = 0; retry < 2; retry++) await assert.rejects(submit(input, {}), /partial-request.*review or repair/);
  assert.equal(writes, 1);
  assert.equal(finalizations, 0);
  assert.equal(hasPendingSubmissionFinalization('partial-request'), false);
});

test('a changed form cannot create another request while earlier finalization is unresolved', async () => {
  let writes = 0;
  const submit = createSubmissionRunner(async (_input: typeof input, _options: object, progress) => {
    writes++; progress.parentSaved('saved-request'); return { requestId: 'saved-request' };
  }, async () => { throw new Error('Unavailable'); });
  await assert.rejects(submit(input, {}));
  await assert.rejects(submit({ ...input, title: 'Later changes' }, {}), /later form changes have not been saved/);
  assert.equal(writes, 1);
});

test('concurrent submits share both the writes and pending finalization', async () => {
  let writes = 0;
  let finalizations = 0;
  let finish!: () => void;
  const submit = createSubmissionRunner(async (_input: typeof input, _options: object, progress) => {
    writes++; progress.parentSaved('request-one'); return { requestId: 'request-one' };
  }, async () => { finalizations++; await new Promise<void>(resolve => { finish = resolve; }); });
  const first = submit(input, {});
  const second = submit({ ...input }, {});
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  assert.equal(writes, 1);
  assert.equal(finalizations, 1);
  finish();
  assert.deepEqual(await first, await second);
});

test('an unknown parent-create result never causes an automatic new create', async () => {
  let creates = 0;
  const submit = createSubmissionRunner(async (_input: typeof input, _options: object): Promise<{ requestId: string }> => {
    creates++; throw new Error('Parent response interrupted');
  }, async () => { assert.fail('Partial data cannot finalize'); });
  await assert.rejects(submit(input, {}), /avoid a duplicate request/);
  await assert.rejects(submit(input, {}), /avoid a duplicate request/);
  assert.equal(creates, 1);
});

test('repair attempts for different saved parents have independent recovery state', async () => {
  let writes = 0;
  const submit = createSubmissionRunner(async (_input: typeof input, options: { requestId: string }, progress) => {
    writes++; progress.parentSaved(options.requestId); return { requestId: options.requestId };
  }, async requestId => { if (requestId === 'first') throw new Error('Pending'); });
  await assert.rejects(submit(input, { requestId: 'first' }));
  assert.deepEqual(await submit(input, { requestId: 'second' }), { requestId: 'second' });
  assert.equal(writes, 2);
});
