import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkflowClient } from '../src/shared/workflowApi.ts';

const requestId = '11111111-1111-4111-8111-111111111111';

test('an uncertain action is not automatically replayed and retains its operation ID for an explicit retry', async () => {
  const sent: Array<{ input: { operationId: string; [key: string]: unknown } }> = [];
  let sequence = 0;
  let fail = true;
  const call = createWorkflowClient({
    newOperationId: () => `operation-${++sequence}`,
    send: async body => {
      sent.push(body);
      if (fail) throw new Error('Connection interrupted');
      return { ok: true, requestId, duplicate: false };
    },
    onConfirmed: () => {},
  });
  await assert.rejects(call(requestId, 'verify', { status: 2, comment: 'Ready' }), /interrupted/);
  assert.equal(sent.length, 1);
  fail = false;
  await call(requestId, 'verify', { comment: 'Ready', status: 2 });
  assert.equal(sent[0].input.operationId, sent[1].input.operationId);
  await call(requestId, 'verify', { status: 2, comment: 'Ready' });
  assert.notEqual(sent[1].input.operationId, sent[2].input.operationId);
});

test('fresh concurrency metadata preserves the identity of an uncertain review retry', async () => {
  const ids: string[] = [];
  let sequence = 0;
  const call = createWorkflowClient({
    newOperationId: () => `operation-${++sequence}`,
    send: async body => { ids.push(body.input.operationId); throw new Error('Unknown result'); },
    onConfirmed: () => {},
  });
  await assert.rejects(call(requestId, 'review', { decisionCode: 1, ifMatch: 'W/"1"' }));
  await assert.rejects(call(requestId, 'review', { decisionCode: 1, ifMatch: 'W/"2"' }));
  assert.deepEqual(ids, ['operation-1', 'operation-1']);
});

test('concurrent repeated input shares one in-flight action', async () => {
  let calls = 0;
  let finish!: (result: { ok: true; requestId: string; duplicate: boolean }) => void;
  const call = createWorkflowClient({
    newOperationId: () => 'operation',
    send: async () => { calls++; return new Promise(resolve => { finish = resolve; }); },
    onConfirmed: () => {},
  });
  const first = call(requestId, 'resubmit', {});
  const second = call(requestId, 'resubmit', {});
  assert.equal(calls, 1);
  finish({ ok: true, requestId, duplicate: false });
  assert.deepEqual(await first, await second);
});

test('same person signing Prepare and Confirm sends two distinct actions', async () => {
  const sent: Array<{ input: { operationId: string; [key: string]: unknown } }> = [];
  let sequence = 0;
  let confirms = 0;
  const call = createWorkflowClient({
    newOperationId: () => `operation-${++sequence}`,
    send: async body => { sent.push(body); return { ok: true, requestId, signatureId: `signature-${sequence}`, duplicate: false }; },
    onConfirmed: () => { confirms++; },
  });
  await call(requestId, 'signature', { section: 'prepare', existingSignatureId: 'saved-signature' });
  await call(requestId, 'signature', { section: 'confirm', existingSignatureId: 'saved-signature' });
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].input.operationId, sent[1].input.operationId);
  assert.equal(sent[0].input.section, 'prepare');
  assert.equal(sent[1].input.section, 'confirm');
  assert.equal(confirms, 2);
});

test('a response for another request never confirms an action', async () => {
  let confirms = 0;
  const call = createWorkflowClient({
    newOperationId: () => 'operation',
    send: async () => ({ ok: true, requestId: 'other-request', duplicate: false }),
    onConfirmed: () => { confirms++; },
  });
  await assert.rejects(call(requestId, 'resubmit', {}), /could not be confirmed/);
  assert.equal(confirms, 0);
});
