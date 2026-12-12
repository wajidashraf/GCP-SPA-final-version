import { BrushCleaning, CalendarRange } from 'lucide-react';
import Button from 'react-bootstrap/Button';
import Offcanvas from 'react-bootstrap/Offcanvas';
import { matterChoices } from '../../data/matterChoices';
import { requestTicketStatusChoices } from '../../data/requestChoices';
import { toSelectOptions } from '../../data/types';
import { DateField, SelectField, TextField } from '../../forms';
import { getSubmissionDateRangeError } from '../../shared/requestListState';
import type { RequestListFilters } from '../../shared/requestListState';
import { requestStatusFilterOptions } from '../../shared/requestStatusPresentation';

const ALL = '__all__';
const selectedFilter = (value: string) => value === ALL ? '' : value;
const stageOptions = [{ label: 'All stages', value: ALL }, ...requestStatusFilterOptions];
const ticketStatusOptions = [{ label: 'All statuses', value: ALL }, ...toSelectOptions(requestTicketStatusChoices)];
const matterTypeOptions = [{ label: 'All matter types', value: ALL }, ...toSelectOptions(matterChoices)];

type RequestFiltersDrawerProps = {
  show: boolean;
  filters: RequestListFilters;
  hasActiveFilters: boolean;
  onChange: (updates: Partial<RequestListFilters>) => void;
  onReset: () => void;
  onClose: () => void;
};

export default function RequestFiltersDrawer({
  show, filters, hasActiveFilters, onChange, onReset, onClose,
}: RequestFiltersDrawerProps) {
  const dateRangeError = getSubmissionDateRangeError(filters);
  const dateErrorId = dateRangeError ? 'rq-submission-date-error' : undefined;

  return (
    <Offcanvas
      id="rq-filters-drawer"
      className="rq-filters-drawer"
      placement="end"
      show={show}
      onHide={onClose}
      aria-labelledby="rq-filters-title"
    >
      <Offcanvas.Header closeButton className="rq-filters-header">
        <Offcanvas.Title as="h2" id="rq-filters-title">Filters</Offcanvas.Title>
      </Offcanvas.Header>
      <Offcanvas.Body className="rq-filter-fields">
        <TextField
          name="projectFilter"
          label="Project"
          value={filters.project}
          onChange={(event) => onChange({ project: event.target.value })}
          placeholder="Search project…"
        />
        <TextField
          name="companyFilter"
          label="Company"
          value={filters.company}
          onChange={(event) => onChange({ company: event.target.value })}
          placeholder="Search company…"
        />
        <TextField
          name="matterTitleFilter"
          label="Matter title"
          value={filters.matterTitle}
          onChange={(event) => onChange({ matterTitle: event.target.value })}
          placeholder="Search matter title…"
        />
        <SelectField
          name="statusFilter"
          label="Stage"
          value={filters.status || ALL}
          onChange={(event) => onChange({ status: selectedFilter(event.target.value) })}
          options={stageOptions}
        />
        <SelectField
          name="ticketStatusFilter"
          label="Status"
          value={filters.ticketStatus || ALL}
          onChange={(event) => onChange({ ticketStatus: selectedFilter(event.target.value) })}
          options={ticketStatusOptions}
        />
        <SelectField
          name="typeFilter"
          label="Matter type"
          value={filters.matterType || ALL}
          onChange={(event) => onChange({ matterType: selectedFilter(event.target.value) })}
          options={matterTypeOptions}
        />
        <fieldset>
          <legend className="rq-date-filter-label">
            <CalendarRange size={14} aria-hidden="true" />
            Submission date
          </legend>
          <div className="rq-date-range">
            <DateField
              name="submittedFrom"
              label="From"
              value={filters.submittedFrom}
              aria-invalid={Boolean(dateRangeError)}
              aria-describedby={dateErrorId}
              onChange={(event) => onChange({ submittedFrom: event.target.value })}
            />
            <DateField
              name="submittedTo"
              label="To"
              value={filters.submittedTo}
              aria-invalid={Boolean(dateRangeError)}
              aria-describedby={dateErrorId}
              onChange={(event) => onChange({ submittedTo: event.target.value })}
            />
          </div>
          {dateRangeError && (
            <div id={dateErrorId} className="rq-date-error" role="alert">
              {dateRangeError}
            </div>
          )}
        </fieldset>
      </Offcanvas.Body>
      <div className="rq-filters-footer">
        <Button variant="outline-secondary" onClick={onReset} disabled={!hasActiveFilters}>
          <BrushCleaning size={16} aria-hidden="true" /> Clear Filters
        </Button>
        <Button onClick={onClose}>Done</Button>
      </div>
    </Offcanvas>
  );
}
