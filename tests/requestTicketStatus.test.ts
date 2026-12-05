import assert from 'node:assert/strict';
import test from 'node:test';
import { mapGcpRequest, DEFAULT_REQUEST_SELECT } from '../src/types/request.ts';
import { getRequestTicketStatusLabel } from '../src/shared/requestStatusPresentation.ts';

test('the SPA can show status when the Dataverse ticket status column has not been provisioned', () => {
  assert.ok(DEFAULT_REQUEST_SELECT.includes('gcp_requeststatus'));
  assert.equal(DEFAULT_REQUEST_SELECT.includes('gcp_ticketstatus'), false);
  assert.equal(getRequestTicketStatusLabel(mapGcpRequest({ gcp_requeststatus: 10 }).status), 'Closed');
});

test('only acknowledged and endorsed stages show Closed on legacy rows', () => {
  for (const stage of [10, 12] as const) {
    assert.equal(getRequestTicketStatusLabel(stage), 'Closed');
  }
});

test('requests in other stages show Open, including those awaiting a letter', () => {
  for (const stage of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 13, 14, 15, 16, 17, 18, 19] as const) {
    assert.equal(getRequestTicketStatusLabel(stage), 'Open');
  }
});

test('status remains unset with no verified stage', () => {
  assert.equal(getRequestTicketStatusLabel(null), 'Not set');
});
