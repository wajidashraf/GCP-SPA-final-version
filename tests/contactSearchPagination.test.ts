import assert from 'node:assert/strict';
import test from 'node:test';
import { buildContactSearchFilter, listContacts } from '../src/shared/services/contactService.ts';
import { invalidateAntiForgeryToken } from '../src/shared/powerPagesApi.ts';

test('name and email search escapes OData literals', () => {
  assert.equal(buildContactSearchFilter(" O'Neil "), "contains(fullname,'O''Neil') or contains(emailaddress1,'O''Neil')");
  assert.equal(buildContactSearchFilter('   '), undefined);
});

test('contact paging follows same-origin contacts links and keeps page size as Prefer rather than a result cap', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  Object.assign(globalThis, { window: { location: { origin: 'https://portal.example' } } });
  const paths: string[] = [];
  globalThis.fetch = async (url, init) => {
    if (url === '/_layout/tokenhtml') return new Response('<input value="test-token" />');
    const path = String(url);
    paths.push(path);
    const query = new URL(path, 'https://portal.example');
    assert.equal(query.searchParams.has('$top'), false);
    assert.equal(new Headers(init?.headers).get('Prefer'), 'odata.maxpagesize=100');
    return Response.json(paths.length === 1
      ? { value: [{ contactid: 'first', fullname: 'First Person' }], '@odata.count': 101, '@odata.nextLink': 'https://portal.example/_api/contacts?$skiptoken=second' }
      : { value: [{ contactid: 'last', fullname: 'Last Person' }] });
  };
  invalidateAntiForgeryToken();
  try {
    const first = await listContacts({ top: 100, filter: buildContactSearchFilter('Person') });
    const second = await listContacts({ top: 100, nextLink: first.nextLink });
    assert.deepEqual([...first.items, ...second.items].map(row => row.contactId), ['first', 'last']);
    assert.equal(first.totalCount, 101);
    assert.equal(paths[1], '/_api/contacts?$skiptoken=second');
    assert.equal(new URL(paths[0], 'https://portal.example').searchParams.get('$filter'), "contains(fullname,'Person') or contains(emailaddress1,'Person')");
    for (const nextLink of ['https://attacker.example/_api/contacts?x=1', '/_api/accounts?x=1', '/_api/contacts(one)', 'https://user:password@portal.example/_api/contacts']) {
      await assert.rejects(listContacts({ nextLink }), /Invalid contact continuation/i);
    }
    assert.equal(paths.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
    Object.assign(globalThis, { window: originalWindow });
    invalidateAntiForgeryToken();
  }
});
