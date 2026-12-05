import { useMemo, useRef, useState } from 'react';
import { CalendarDays, Copy, Eye, LayoutGrid, List, Pencil, Plus, RefreshCw, Search } from 'lucide-react';
import { matterChoices } from '../../data/matterChoices';
import { requestCategoryChoices } from '../../data/requestChoices';
import type { SlaConfiguration } from '../../types/sla';
import { formatSlaDate } from './presentation';
import { filterSlaConfigurations, paginateSlaConfigurations, summarizeSlaConfiguration, type SlaBrowserFilters } from './configurationBrowser';

type Props = {
  records: SlaConfiguration[];
  loading: boolean;
  disabled: boolean;
  onCreate: (type: SlaConfiguration['configurationType']) => void;
  onOpen: (record: SlaConfiguration, asNew?: boolean) => void;
  onRefresh: () => void;
};

export default function SlaConfigurationBrowser({ records, loading, disabled, onCreate, onOpen, onRefresh }: Props) {
  const [view, setView] = useState<'cards' | 'list'>('cards');
  const [type, setType] = useState<SlaConfiguration['configurationType']>('policy');
  const [matter, setMatter] = useState('all');
  const [category, setCategory] = useState('all');
  const [status, setStatus] = useState<SlaBrowserFilters['status']>('all');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const resultsRef = useRef<HTMLParagraphElement>(null);
  const filtered = useMemo(() => filterSlaConfigurations(records, { type, matter, category, status, query }), [records, type, matter, category, status, query]);
  const pagination = paginateSlaConfigurations(filtered, page);
  const changeFilter = (update: () => void) => { update(); setPage(1); };
  const changePage = (next: number) => {
    setPage(next);
    requestAnimationFrame(() => {
      resultsRef.current?.focus({ preventScroll: true });
      resultsRef.current?.scrollIntoView({ block: 'start' });
    });
  };
  const pageNumbers = [...new Set([1, ...Array.from({ length: 5 }, (_, index) => pagination.page - 2 + index), pagination.pageCount])].filter(number => number >= 1 && number <= pagination.pageCount).sort((a, b) => a - b);
  const total = records.filter(record => record.configurationType === type).length;
  const reset = () => { setMatter('all'); setCategory('all'); setStatus('all'); setQuery(''); setPage(1); };
  const actions = (record: SlaConfiguration, compact = false) => <div className="sla-card-actions">
    <button type="button" className={`sla-browser-button ${record.status === 'Draft' ? 'is-primary' : compact ? 'sla-list-icon' : ''}`} disabled={disabled} title={record.status === 'Draft' ? 'Edit draft' : 'View revision'} aria-label={`${record.status === 'Draft' ? 'Edit draft' : 'View'} ${record.name}, revision ${record.version}`} onClick={() => onOpen(record)}>
      {record.status === 'Draft' ? <Pencil size={14} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}<span className={compact && record.status !== 'Draft' ? 'visually-hidden' : undefined}>{record.status === 'Draft' ? 'Edit draft' : 'View'}</span>
    </button>
    {record.status !== 'Draft' ? <button type="button" className={`sla-browser-button ${compact ? 'sla-list-icon' : ''}`} disabled={disabled} title="Create new draft" aria-label={`New draft from ${record.name}, revision ${record.version}`} onClick={() => onOpen(record, true)}>{compact ? <Pencil size={16} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}<span className={compact ? 'visually-hidden' : undefined}>New draft</span></button> : null}
  </div>;
  const badge = (record: SlaConfiguration) => {
    const off = record.configurationType === 'policy' && record.status === 'Published' && record.document.rules.every(rule => !rule.enabled);
    return <span className={`sla-config-badge is-${off ? 'off' : record.status.toLowerCase()}`} title={off ? 'Published revision with stage tracking disabled' : undefined}>{off ? 'Tracking off' : record.status}</span>;
  };
  const metadata = (record: SlaConfiguration) => <span className="sla-card-meta">Revision {record.version}{record.publishedOn ? <><br />Published {formatSlaDate(record.publishedOn)}</> : null}</span>;

  return <div className="sla-browser">
    <div className="sla-browser-topline">
      <div className="sla-browser-title"><h2>{type === 'policy' ? 'SLA policies' : 'Holiday calendars'}</h2><p>{total} saved {total === 1 ? 'revision' : 'revisions'}</p></div>
      <div className="sla-browser-create">
        <label className="sla-type-select"><span className="visually-hidden">Configuration type</span><select aria-label="Configuration type" value={type} onChange={event => changeFilter(() => { setType(event.target.value as SlaConfiguration['configurationType']); setStatus('all'); })}><option value="policy">Stage policies</option><option value="holidays">Holiday calendars</option></select></label>
        <button type="button" className="sla-browser-button" disabled={disabled} onClick={() => onCreate('holidays')}><CalendarDays size={16} aria-hidden="true" /> New holiday calendar</button>
        <button type="button" className="sla-browser-button is-primary" disabled={disabled} onClick={() => onCreate('policy')}><Plus size={16} aria-hidden="true" /> New policy</button>
      </div>
    </div>
    <div className="sla-browser-filters">
      <label className="sla-browser-search"><Search size={17} aria-hidden="true" /><span className="visually-hidden">Search configurations</span><input type="search" placeholder="Search configurations" value={query} onChange={event => changeFilter(() => setQuery(event.target.value))} /></label>
      {type === 'policy' ? <label><span className="visually-hidden">Filter by request type</span><select aria-label="Filter by request type" value={matter} onChange={event => changeFilter(() => setMatter(event.target.value))}><option value="all">All requests</option>{matterChoices.map(choice => <option key={choice.value} value={choice.value}>{choice.code === 'Others' ? `${choice.channel.toUpperCase()} Others` : choice.code}</option>)}</select></label> : null}
      <label><span className="visually-hidden">Filter by status</span><select aria-label="Filter by status" value={status} onChange={event => changeFilter(() => setStatus(event.target.value as SlaBrowserFilters['status']))}><option value="all">All statuses</option><option value="Published">Published</option><option value="Draft">Draft</option>{type === 'policy' ? <option value="off">Tracking off</option> : null}<option value="Retired">Retired</option></select></label>
      {type === 'policy' ? <label><span className="visually-hidden">Filter by category</span><select aria-label="Filter by category" value={category} onChange={event => changeFilter(() => setCategory(event.target.value))}><option value="all">All categories</option>{requestCategoryChoices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}</select></label> : null}
      <button type="button" className="sla-browser-button sla-browser-refresh" aria-label="Refresh revisions" disabled={disabled} onClick={onRefresh}><RefreshCw size={17} className={loading ? 'sla-spinning' : ''} aria-hidden="true" /></button>
      <div className="sla-view-switch" role="group" aria-label="Configuration view">
        <button type="button" aria-pressed={view === 'cards'} onClick={() => setView('cards')}><LayoutGrid size={15} aria-hidden="true" /> Cards</button>
        <button type="button" aria-pressed={view === 'list'} onClick={() => setView('list')}><List size={16} aria-hidden="true" /> List</button>
      </div>
    </div>
    <p ref={resultsRef} tabIndex={-1} className="sla-browser-results" role="status">{loading ? 'Loading saved revisions…' : `Showing ${pagination.start}–${pagination.end} of ${pagination.total} matching ${type === 'policy' ? 'policy' : 'calendar'} revisions. ${total} saved in total.`} {type === 'policy' && matter !== 'all' ? 'Includes compatible policies for all request types.' : ''}</p>
    {!loading && !filtered.length ? <div className="sla-browser-empty"><CalendarDays size={30} aria-hidden="true" /><h2>{total ? 'No configurations match these filters' : `No saved ${type === 'policy' ? 'stage policies' : 'holiday calendars'} yet`}</h2><p>{total ? 'Try another request type, status or search term.' : 'Start with an approved Malaysia holiday calendar, then configure the stages you want to track.'}</p>{total ? <button type="button" className="sla-browser-button" onClick={reset}>Clear filters</button> : <button type="button" className="sla-browser-button is-primary" disabled={disabled} onClick={() => onCreate(type)}><Plus size={16} aria-hidden="true" />Create {type === 'policy' ? 'policy' : 'holiday calendar'}</button>}</div> : null}
    {filtered.length > 0 && view === 'cards' ? <div className="sla-policy-grid" aria-label="Configuration cards">{pagination.items.map(record => {
      const summary = summarizeSlaConfiguration(record);
      return <article className="sla-policy-card" key={record.id}>
        <header><div className="sla-card-tags"><span>{summary.matter}</span><span>{summary.category}</span></div>{badge(record)}</header>
        <h2>{record.name}</h2>
        {record.configurationType === 'policy' ? <>
          <div className="sla-card-progress"><span>Tracked stages</span><strong>{summary.tracked.length} of {summary.supportedCount}</strong></div>
          <div className="sla-card-pips" aria-hidden="true">{Array.from({ length: summary.supportedCount }, (_, index) => <i key={index} className={index < summary.tracked.length ? 'is-on' : ''} />)}</div>
          {summary.tracked.length ? <ul className="sla-card-deadlines">{summary.tracked.slice(0, 3).map(rule => <li key={rule.key}><span>{rule.label}</span><strong>{rule.duration}</strong></li>)}{summary.tracked.length > 3 ? <li className="sla-card-more">+ {summary.tracked.length - 3} more tracked stages</li> : null}</ul> : <p className="sla-card-off">Tracking is off in this revision. Other published policies may still apply.</p>}
          {summary.unavailableCount ? <p className="sla-card-warning">{summary.unavailableCount} enabled stage setting(s) need a scope review.</p> : null}
        </> : <div className="sla-calendar-summary"><CalendarDays size={24} aria-hidden="true" /><dl><dt>Calendar coverage</dt><dd>{record.document.coverageStart} – {record.document.coverageEnd}</dd><dt>Malaysia · MYT (UTC+8)</dt><dd>{record.document.holidays.length} holiday dates · {record.document.approved ? 'Approval confirmed' : 'Approval needed'}</dd></dl></div>}
        <footer>{metadata(record)}{actions(record)}</footer>
      </article>;
    })}</div> : null}
    {filtered.length > 0 && view === 'list' ? <div className="sla-config-list"><table className="sla-config-table"><caption className="visually-hidden">Saved SLA configuration revisions</caption><thead><tr><th scope="col">{type === 'policy' ? 'Policy' : 'Calendar'}</th><th scope="col">Request</th><th scope="col">Category</th><th scope="col">Status</th><th scope="col">{type === 'policy' ? 'Tracked' : 'Coverage'}</th><th scope="col">Updated</th><th scope="col"><span className="visually-hidden">Actions</span></th></tr></thead><tbody>{pagination.items.map(record => {
      const summary = summarizeSlaConfiguration(record);
      const calendarName = record.configurationType === 'policy' ? records.find(item => item.configurationType === 'holidays' && item.document.version === record.document.calendarVersion)?.name : 'Malaysia · MYT (UTC+8)';
      return <tr key={record.id}><th scope="row"><span>{record.name}</span><small>Rev {record.version} · {calendarName || 'Calendar unavailable'}</small></th><td data-label="Request"><span className="sla-list-request">{record.configurationType === 'policy' ? summary.matter : 'Calendar'}</span></td><td data-label="Category">{summary.category}</td><td data-label="Status">{badge(record)}</td><td data-label={type === 'policy' ? 'Tracked' : 'Coverage'}>{record.configurationType === 'policy' ? <><strong>{summary.tracked.length}</strong> of {summary.supportedCount}</> : <>{record.document.coverageStart}<small>to {record.document.coverageEnd}</small></>}</td><td data-label="Updated">{record.publishedOn ? `Published ${formatSlaDate(record.publishedOn)}` : 'Saved draft'}</td><td data-label="Actions">{actions(record, true)}</td></tr>;
    })}</tbody></table></div> : null}
    {pagination.pageCount > 1 ? <nav className="sla-config-pagination" aria-label="Configuration pagination"><span>Page {pagination.page} of {pagination.pageCount} · 20 per page</span><div><button type="button" className="sla-browser-button" disabled={pagination.page === 1} onClick={() => changePage(pagination.page - 1)}>Previous</button>{pageNumbers.map((number, index) => <span key={number}>{index > 0 && number - pageNumbers[index - 1] > 1 ? <span className="sla-page-gap" aria-hidden="true">…</span> : null}<button type="button" className="sla-browser-button" aria-label={`Page ${number}`} aria-current={pagination.page === number ? 'page' : undefined} onClick={() => changePage(number)}>{number}</button></span>)}<button type="button" className="sla-browser-button" disabled={pagination.page === pagination.pageCount} onClick={() => changePage(pagination.page + 1)}>Next</button></div></nav> : null}
    <p className="sla-browser-footnote">Saved revisions include history. These counts do not identify currently effective policies or active request deadlines.</p>
  </div>;
}
