import assert from 'node:assert/strict';
import test from 'node:test';
import * as workflow from '../src/shared/workflowApi.ts';

const requestId = '11111111-1111-4111-8111-111111111111';
const signatureId = '22222222-2222-4222-8222-222222222222';

test('signature image read sends identifiers only and returns a protected image blob', async () => {
  const calls: unknown[] = [];
  const signal = new AbortController().signal;
  const read = workflow.createSignatureImageReader({
    send: async (body, actualSignal) => { calls.push({ body, signal: actualSignal }); return new Response(new Uint8Array([137, 80]), { headers: { 'Content-Type': 'image/png' } }); },
    unauthorized: () => assert.fail('unexpected authentication failure'),
  });
  const image = await read(requestId, signatureId, signal);
  assert.equal(image.type, 'image/png');
  assert.equal(image.size, 2);
  assert.deepEqual(calls, [{ body: { requestId, imageSignatureId: signatureId }, signal }]);
});

test('signature image read clears expired authentication and never accepts error HTML as an image', async () => {
  let cleared = 0;
  const read = workflow.createSignatureImageReader({ send: async () => new Response('{"error":"Sign in again"}', { status: 401 }), unauthorized: () => { cleared++; } });
  await assert.rejects(read(requestId, signatureId), /Sign in again/);
  assert.equal(cleared, 1);
  const html = workflow.createSignatureImageReader({ send: async () => new Response('<html>Sign in</html>', { headers: { 'Content-Type': 'text/html' } }), unauthorized() {} });
  await assert.rejects(html(requestId, signatureId), /image/i);
});

test('invalid image identifiers and oversized bodies fail without returning a blob URL', async () => {
  const invalid = workflow.createSignatureImageReader({ send: async () => assert.fail('must not send'), unauthorized() {} });
  await assert.rejects(invalid('invalid', signatureId), /identifier/i);
  const oversized = workflow.createSignatureImageReader({ send: async () => new Response(new Uint8Array(5 * 1024 * 1024 + 1), { headers: { 'Content-Type': 'image/png' } }), unauthorized() {} });
  await assert.rejects(oversized(requestId, signatureId), /image/i);
});
