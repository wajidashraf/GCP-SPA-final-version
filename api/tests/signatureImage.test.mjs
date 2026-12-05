import assert from 'node:assert/strict';
import test from 'node:test';
import * as reads from '../dist/src/sla/workflowReadHandlers.js';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const requestId = id(1), sourceId = id(2), signatureId = id(3), contactId = id(4), siteId = id(5);
const identity = { contactId, siteId };
const image = { bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), contentType: 'image/png' };
const parent = n => ({ gcp_requestid: n, '@odata.etag': 'W/"7"' });
const row = (overrides = {}) => ({ gcp_signatureid: signatureId, _gcp_request_value: requestId, _gcp_signatory_value: contactId, gcp_signurl: 'https://company.sharepoint.com/sites/portal/Documents/signatures/' + requestId + '/signature.png', ...overrides });
function io(signature = row()) {
  const checked = [], downloaded = [];
  return { checked, downloaded, signatureUrlUsable: value => value?.startsWith('https://company.sharepoint.com/'),
    request: async n => { checked.push(n); return parent(n); },
    signature: async n => n === signatureId ? signature : null,
    signatureImage: async (url, source) => { downloaded.push({ url, source }); return image; },
  };
}

test('signature image requires access to the current request before reading the signature', async () => {
  const store = io(); store.request = async () => null; store.signature = async () => assert.fail('must not read signature');
  await assert.rejects(() => reads.readWorkflowSignatureImage(requestId, signatureId, identity, store), /unavailable/i);
  assert.equal(store.downloaded.length, 0);
});
test('current-request image is returned only from the server-stored signature URL', async () => {
  const store = io();
  const actual = await reads.readWorkflowSignatureImage(requestId, signatureId, identity, store);
  assert.deepEqual(actual, image);
  assert.equal(store.downloaded[0].source, requestId);
});
test('own reusable image also requires read access to its original request', async () => {
  const store = io(row({ _gcp_request_value: sourceId }));
  assert.deepEqual(await reads.readWorkflowSignatureImage(requestId, signatureId, identity, store), image);
  assert.deepEqual(store.checked, [requestId, sourceId]);
  store.request = async n => n === requestId ? parent(n) : null;
  await assert.rejects(() => reads.readWorkflowSignatureImage(requestId, signatureId, identity, store), /unavailable/i);
  assert.equal(store.downloaded.length, 1);
});
test('another persons reusable signature is denied before downloading any file', async () => {
  const store = io(row({ _gcp_request_value: sourceId, _gcp_signatory_value: id(8) }));
  await assert.rejects(() => reads.readWorkflowSignatureImage(requestId, signatureId, identity, store), /unavailable/i);
  assert.equal(store.downloaded.length, 0);
});

test('confirmed reused images and reuse-of-reuse retain their original asset folder with every source access checked', async () => {
  const { readConfiguredSignatureImage } = await import('../dist/src/sharepoint/signatureImage.js');
  const assetRequestId = id(7);
  const assetUrl = 'https://company.sharepoint.com/sites/portal/Documents/signatures/' + assetRequestId + '/signature.png';
  const drive = 'https://company.sharepoint.com/sites/portal/Documents';
  for (const boundRequestId of [requestId, sourceId]) {
    const store = io(row({ _gcp_request_value: boundRequestId, gcp_signurl: assetUrl }));
    store.signatureImage = (url, source) => readConfiguredSignatureImage(url, source, {
      rootFolder: '', drive: async () => ({ id: 'drive', webUrl: drive }),
      item: async path => { assert.match(path, new RegExp(assetRequestId)); return { id: 'item', size: image.bytes.length, file: { mimeType: 'image/png' } }; },
      content: async () => image.bytes.buffer,
    });
    assert.deepEqual(await reads.readWorkflowSignatureImage(requestId, signatureId, identity, store), image);
    assert.deepEqual(store.checked, boundRequestId === requestId ? [requestId, assetRequestId] : [requestId, sourceId, assetRequestId]);
    store.request = async n => n === assetRequestId ? null : parent(n);
    await assert.rejects(() => reads.readWorkflowSignatureImage(requestId, signatureId, identity, store), /unavailable/i);
  }
});
test('untrusted stored hosts and mismatched row identity never reach SharePoint', async () => {
  for (const signature of [row({ gcp_signurl: 'https://evil.test/image.png' }), row({ gcp_signatureid: id(9) })]) {
    const store = io(signature);
    await assert.rejects(() => reads.readWorkflowSignatureImage(requestId, signatureId, identity, store));
    assert.equal(store.downloaded.length, 0);
  }
});

test('image handler retains authentication, portal activation, strict identifiers and non-cacheable image headers', async () => {
  const { AuthError } = await import('../dist/src/auth/validateToken.js');
  let ioCount = 0;
  const deps = { authenticate: async () => ({ contactId, portalBaseUrl: 'https://portal.example.test' }), assertMapping() {}, assertEnabled() {},
    runForPortal: async (_portal, task) => task(), identity: () => identity, createIo: () => { ioCount++; return io(); } };
  const req = body => ({ method: 'POST', headers: new Headers(), json: async () => body });
  const context = { error() {} };
  const handler = reads.createFreshWorkflowSignaturesHandler(deps);
  for (const bad of [{ requestId, imageSignatureId: 'invalid' }, { requestId, imageSignatureId: signatureId, url: 'https://evil.test/x' }, { requestId, imageSignatureId: signatureId, actorContactId: id(9) }]) {
    assert.equal((await handler(req(bad), context)).status, 400);
  }
  assert.equal(ioCount, 0);
  const denied = reads.createFreshWorkflowSignaturesHandler({ ...deps, authenticate: async () => { throw new AuthError('Missing token', 401); } });
  assert.equal((await denied(req({ requestId, imageSignatureId: signatureId }), context)).status, 401);
  assert.equal(ioCount, 0);
  const actual = await handler(req({ requestId, imageSignatureId: signatureId }), context);
  assert.equal(actual.status, 200);
  assert.equal(actual.headers['Cache-Control'], 'no-store');
  assert.equal(actual.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(actual.headers['Content-Type'], 'image/png');
  assert.deepEqual(actual.body, image.bytes);
});

test('configured library and source request folder constrain all image paths', async () => {
  const { signatureDriveItemPath } = await import('../dist/src/sharepoint/signatureImage.js');
  const drive = 'https://company.sharepoint.com/sites/portal/Shared%20Documents';
  const base = drive + '/signatures/' + requestId + '/';
  assert.equal(signatureDriveItemPath(base + 'my%20signature.png?download=1', drive, requestId), 'signatures/' + requestId + '/my%20signature.png');
  for (const url of [base.replace('company.sharepoint.com', 'evil.test') + 'a.png', drive + 'Other/signatures/' + requestId + '/a.png', drive + '/signatures/' + sourceId + '/a.png', base + 'sub/a.png', base + '%2e%2e/a.png', base + '%252e%252e%252fsecret.png']) {
    assert.throws(() => signatureDriveItemPath(url, drive, requestId), /signature|image|path/i);
  }
});

test('opaque configured SharePoint IDs resolve the signature host from the configured drive', async () => {
  const { resolveConfiguredSignatureHostname } = await import('../dist/src/sharepoint/signatureImage.js');
  let reads = 0;
  const drive = async () => { reads++; return { webUrl: 'https://company.sharepoint.com/sites/portal/Documents' }; };
  assert.equal(await resolveConfiguredSignatureHostname({ sharepointHostname: '', sharepointSiteId: id(9) }, drive), 'company.sharepoint.com');
  assert.equal(reads, 1);
  assert.equal(await resolveConfiguredSignatureHostname({ sharepointHostname: 'company.sharepoint.com', sharepointSiteId: '' }, drive), 'company.sharepoint.com');
  assert.equal(await resolveConfiguredSignatureHostname({ sharepointHostname: '', sharepointSiteId: 'company.sharepoint.com,site,web' }, drive), 'company.sharepoint.com');
  assert.equal(reads, 1, 'explicit host forms do not require another Graph read');
  await assert.rejects(resolveConfiguredSignatureHostname({ sharepointHostname: 'company.sharepoint.com/evil', sharepointSiteId: '' }, drive));
});

test('asynchronous hostname checks cannot expose an invalid signature URL as a truthy Promise', async () => {
  const store = io(); store.signatures = async () => [row()];
  store.signatureUrlUsable = async () => false;
  const result = await reads.readFreshWorkflowSignatures(requestId, identity, store);
  assert.equal(result.signatures[0].signUrl, null);
  await assert.rejects(() => reads.readWorkflowSignatureImage(requestId, signatureId, identity, store));
  assert.equal(store.downloaded.length, 0);
});
test('image pipeline verifies metadata before content and permits only bounded PNG/JPEG bytes', async () => {
  const { readConfiguredSignatureImage } = await import('../dist/src/sharepoint/signatureImage.js');
  const drive = 'https://company.sharepoint.com/sites/portal/Documents';
  let contents = 0;
  const store = { drive: async () => ({ id: 'drive', webUrl: drive }), rootFolder: '',
    item: async () => ({ id: 'item', size: image.bytes.length, file: { mimeType: 'image/png' } }),
    content: async () => { contents++; return image.bytes.buffer; } };
  assert.deepEqual(await readConfiguredSignatureImage(row().gcp_signurl, requestId, store), image);
  for (const metadata of [{ id: 'item', size: 6 * 1024 * 1024, file: { mimeType: 'image/png' } }, { id: 'item', size: 8, file: { mimeType: 'image/svg+xml' } }]) {
    store.item = async () => metadata;
    await assert.rejects(() => readConfiguredSignatureImage(row().gcp_signurl, requestId, store));
    assert.equal(contents, 1);
  }
  store.item = async () => ({ id: 'item', size: 8, file: { mimeType: 'image/png' } });
  store.content = async () => new TextEncoder().encode('<script>').buffer;
  await assert.rejects(() => readConfiguredSignatureImage(row().gcp_signurl, requestId, store), /image/i);
});
