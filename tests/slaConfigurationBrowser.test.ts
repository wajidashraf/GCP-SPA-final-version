import assert from 'node:assert/strict';
import test from 'node:test';
import { filterSlaConfigurations, formatSlaRuleDuration, paginateSlaConfigurations, summarizeSlaConfiguration } from '../src/components/sla/configurationBrowser.ts';
import type { SlaConfiguration } from '../src/types/sla.ts';
import { matterChoices } from '../src/data/matterChoices.ts';
import { requestCategoryChoices } from '../src/data/requestChoices.ts';

const gcpc = requestCategoryChoices.find(choice => choice.label === 'GCPC')!.value;
const gcp = requestCategoryChoices.find(choice => choice.label === 'GCP')!.value;
const rtp = matterChoices.find(choice => choice.code === 'RTP')!.value;
const pp = matterChoices.find(choice => choice.code === 'PP')!.value;
const policy = (id: string, matter: number | null, category: number | null = gcpc): SlaConfiguration => ({
  id, name: `${id} policy`, configurationType: 'policy', version: 1, status: 'Published', etag: '1',
  document: { schemaVersion: 1, version: id, siteId: 'site', category, matter, calendarVersion: 'calendar', rules: [
    { stepKey: 'verifier_approval', enabled: true, duration: { amount: 1, unit: 'days', basis: 'business' }, reminder: { enabled: true, hoursBeforeDue: 2 }, breachEmail: true },
  ] },
});

test('RTP and PP filters include compatible broad policies and preserve historical revisions', () => {
  const records = [policy('RTP', rtp), policy('PP', pp), policy('broad', null), policy('wrong-family', null, gcp), policy('all', null, null)];
  assert.deepEqual(filterSlaConfigurations(records, { type: 'policy', matter: String(rtp) }).map(record => record.id), ['RTP', 'broad', 'all']);
  assert.deepEqual(filterSlaConfigurations(records, { type: 'policy', matter: String(pp) }).map(record => record.id), ['PP', 'broad', 'all']);
  const newer = { ...records[0], id: 'RTP-new', version: 2 };
  assert.equal(filterSlaConfigurations([...records, newer], { type: 'policy', matter: String(rtp) }).length, 4);
});

test('status and search combine without mutating stored policy documents', () => {
  const draft = policy('PP draft', pp); draft.status = 'Draft';
  const off = policy('PP off', pp); if (off.configurationType === 'policy') off.document.rules[0].enabled = false;
  const retired = policy('PP retired', pp); retired.status = 'Retired';
  const records = [policy('RTP', rtp), draft, off, retired];
  const before = structuredClone(records);
  assert.deepEqual(filterSlaConfigurations(records, { type: 'policy', status: 'off', query: ' procurement ' }).map(record => record.id), ['PP off']);
  assert.deepEqual(filterSlaConfigurations(records, { type: 'policy', status: 'Draft' }).map(record => record.id), ['PP draft']);
  assert.deepEqual(filterSlaConfigurations(records, { type: 'policy', status: 'Published' }).map(record => record.id), ['RTP', 'PP off']);
  assert.deepEqual(filterSlaConfigurations(records, { type: 'policy', status: 'Retired' }).map(record => record.id), ['PP retired']);
  assert.deepEqual(records, before);
});

test('category-only filters respect the family of a specific matter even with All categories saved', () => {
  const revisedPp = matterChoices.find(choice => choice.code === 'R-PP')!.value;
  const records = [policy('RTP all categories', rtp, null), policy('R-PP all categories', revisedPp, null), policy('All families', null, null)];
  assert.deepEqual(filterSlaConfigurations(records, { type: 'policy', category: String(gcpc) }).map(record => record.id), ['RTP all categories', 'All families']);
  assert.deepEqual(filterSlaConfigurations(records, { type: 'policy', category: String(gcp) }).map(record => record.id), ['R-PP all categories', 'All families']);
});

test('summary uses actual RTP/PP reachability and flags enabled unavailable rules', () => {
  const record = policy('RTP', rtp);
  if (record.configurationType !== 'policy') throw new Error('Expected policy');
  record.document.rules.push({ ...record.document.rules[0], stepKey: 'engagement_booking' });
  const summary = summarizeSlaConfiguration(record);
  assert.equal(summary.matter, 'RTP');
  assert.equal(summary.category, 'GCPC');
  assert.equal(summary.tracked.length, 1);
  assert.equal(summary.unavailableCount, 1);
  assert.equal(summary.tracked[0].duration, '1 business day');
  const procurement = summarizeSlaConfiguration(policy('PP', pp));
  assert.ok(procurement.supportedCount > summary.supportedCount);
});

test('calendar filtering and summaries remain separate from stage policies', () => {
  const calendar: SlaConfiguration = {
    id: 'cal', name: 'Malaysia 2026', configurationType: 'holidays', version: 1, status: 'Published', etag: '1',
    document: { schemaVersion: 1, version: 'cal', timeZone: 'Asia/Kuala_Lumpur', coverageStart: '2026-01-01', coverageEnd: '2026-12-31', holidays: [{ date: '2026-01-01', name: 'New Year' }], weekendDays: [0, 6], approved: true },
  };
  assert.deepEqual(filterSlaConfigurations([calendar, policy('PP', pp)], { type: 'holidays', matter: String(pp) }), [calendar]);
  assert.equal(summarizeSlaConfiguration(calendar).tracked.length, 0);
  assert.equal(filterSlaConfigurations([calendar], { type: 'holidays', status: 'off' }).length, 0);
});

test('fractional-hour budgets stay readable without changing their saved precision', () => {
  assert.equal(formatSlaRuleDuration({ amount: 1 / 12, unit: 'hours' }), '5 business minutes');
  assert.equal(formatSlaRuleDuration({ amount: 0.5, unit: 'hours' }), '30 business minutes');
  assert.equal(formatSlaRuleDuration({ amount: 1, unit: 'hours' }), '1 business hour');
  assert.equal(formatSlaRuleDuration({ amount: 2, unit: 'days' }), '2 business days');
  assert.equal(formatSlaRuleDuration({ amount: 1.23456789, unit: 'hours' }), '≈ 1.23457 business hours');
});

test('pagination shows batches of 20 with no gaps, duplicates or data changes', () => {
  const records = Array.from({ length: 45 }, (_, index) => policy(`RTP ${index}`, rtp));
  const before = structuredClone(records);
  const first = paginateSlaConfigurations(records, 1);
  const second = paginateSlaConfigurations(records, 2);
  const last = paginateSlaConfigurations(records, 3);
  assert.deepEqual([first.items.length, second.items.length, last.items.length], [20, 20, 5]);
  assert.deepEqual([first.start, first.end, second.start, second.end, last.start, last.end], [1, 20, 21, 40, 41, 45]);
  assert.equal(first.pageCount, 3);
  assert.deepEqual([...first.items, ...second.items, ...last.items], records);
  assert.deepEqual(records, before);
});

test('pagination clamps invalid/outdated pages and handles an empty result', () => {
  const records = Array.from({ length: 21 }, (_, index) => policy(`PP ${index}`, pp));
  assert.equal(paginateSlaConfigurations(records, 99).page, 2);
  assert.equal(paginateSlaConfigurations(records, 0).page, 1);
  assert.equal(paginateSlaConfigurations(records, NaN).page, 1);
  assert.equal(paginateSlaConfigurations(records, Infinity).page, 1);
  assert.deepEqual(paginateSlaConfigurations([], 2), { items: [], page: 1, pageCount: 1, start: 0, end: 0, total: 0 });
});

test('filters apply to all revisions before the 20-record page is selected', () => {
  const records = [...Array.from({ length: 25 }, (_, index) => policy(`RTP ${index}`, rtp)), ...Array.from({ length: 5 }, (_, index) => policy(`PP ${index}`, pp))];
  const matches = filterSlaConfigurations(records, { type: 'policy', matter: String(pp) });
  const page = paginateSlaConfigurations(matches, 1);
  assert.equal(page.total, 5);
  assert.equal(page.pageCount, 1);
  assert.ok(page.items.every(record => record.name.startsWith('PP')));
});
