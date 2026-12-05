import { useCallback, useEffect, useRef, useState } from 'react';
import { loadSlaSummaries } from '../slaApi';
import { retainRequestedSlaSummaries } from '../slaSummaryState';
import type { SlaRequestSummary } from '../../types/sla';

/** One batched subscription per list/detail; time derives from the server clock. */
export function useSlaSummaries(requestIds: readonly string[], refreshKey?: unknown) {
  const idsKey = [...new Set(requestIds.map(id => id.toLowerCase()))].sort().join(',');
  const [summaries, setSummaries] = useState<ReadonlyMap<string, SlaRequestSummary>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [now, setNow] = useState<number | null>(null);
  const [revision, setRevision] = useState(0);
  const clock = useRef<{ server: number; monotonic: number } | null>(null);
  const refresh = useCallback(() => setRevision(value => value + 1), []);

  useEffect(() => {
    const ids = idsKey ? idsKey.split(',') : [];
    if (!ids.length) {
      setSummaries(new Map());
      setError(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    let stopped = false;
    let fetching = false;
    const load = async () => {
      if (fetching || stopped) return;
      fetching = true;
      setLoading(true);
      try {
        const batches: string[][] = [];
        for (let index = 0; index < ids.length; index += 100) batches.push(ids.slice(index, index + 100));
        const results = await Promise.all(batches.map(batch => loadSlaSummaries(batch, controller.signal)));
        if (stopped) return;
        const server = Math.max(...results.map(result => Date.parse(result.serverNow)));
        clock.current = { server, monotonic: performance.now() };
        setNow(server);
        setSummaries(new Map(results.flatMap(result => result.requests.map(row => [row.requestId.toLowerCase(), row] as const))));
        setError(null);
      } catch (failure) {
        if (stopped) return;
        // Keep issued clocks as evidence; the error prevents stale on-time labels.
        setSummaries(previous => retainRequestedSlaSummaries(previous, ids));
        setError(failure instanceof Error ? failure.message : 'SLA information is unavailable.');
      } finally {
        fetching = false;
        if (!stopped) setLoading(false);
      }
    };
    void load();
    const refreshTimer = window.setInterval(() => void load(), 60_000);
    const tickTimer = window.setInterval(() => {
      if (clock.current) setNow(clock.current.server + performance.now() - clock.current.monotonic);
    }, 15_000);
    const onFocus = () => void load();
    const onVisibility = () => { if (document.visibilityState === 'visible') void load(); };
    window.addEventListener('focus', onFocus);
    window.addEventListener('gcp:sla-refresh', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopped = true;
      controller.abort();
      window.clearInterval(refreshTimer);
      window.clearInterval(tickTimer);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('gcp:sla-refresh', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [idsKey, revision, refreshKey]);

  return { summaries, error, loading, now, refresh };
}
