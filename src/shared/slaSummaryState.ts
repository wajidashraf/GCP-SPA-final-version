import type { SlaRequestSummary } from '../types/sla';

/** Preserve issued clocks on refresh failure, scoped to the current subscription. */
export function retainRequestedSlaSummaries(
  summaries: ReadonlyMap<string, SlaRequestSummary>, requestIds: readonly string[],
): ReadonlyMap<string, SlaRequestSummary> {
  const requested = new Set(requestIds);
  return new Map([...summaries].filter(([id]) => requested.has(id)));
}
