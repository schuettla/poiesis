import { useCallback, useEffect, useRef, useState } from "react";
import type { Page } from "./api";
import { useKept } from "./useKept";

interface Loaded<T> extends Page<T> {
  /** The query these rows answer. */
  key: string;
}

/**
 * A list read one page at a time. A new `queryKey` starts again from the top; a changed
 * `reloadOn` reads as many rows again as are showing. The rows on screen stay until the new
 * ones arrive, and what was read is kept, so coming back finds the list as it was left.
 */
export function usePaged<T extends { id: string }>(
  cacheKey: string,
  queryKey: string,
  fetchPage: (offset: number, limit: number) => Promise<Page<T>>,
  pageSize: number,
  reloadOn: unknown
) {
  const [cached, keep] = useKept<Loaded<T> | null>(cacheKey, null);
  const [data, setData] = useState<Loaded<T> | null>(cached);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Read by `loadMore`, which stays the same function while these change.
  const now = useRef({ data, queryKey, fetchPage });
  now.current.queryKey = queryKey;
  now.current.fetchPage = fetchPage;
  /** Counts first-page reads, so an answer to an earlier query is dropped. */
  const turn = useRef(0);
  const busy = useRef(false);

  const show = useCallback(
    (next: Loaded<T>) => {
      now.current.data = next;
      setData(next);
      setFailed(false);
      keep(next);
    },
    [keep]
  );

  useEffect(() => {
    const mine = ++turn.current;
    busy.current = true;
    const held = now.current.data;
    const limit = held?.key === queryKey ? Math.max(pageSize, held.items.length) : pageSize;
    now.current
      .fetchPage(0, limit)
      .then((page) => {
        if (mine !== turn.current) return;
        busy.current = false;
        show({ key: queryKey, ...page });
      })
      .catch(() => {
        if (mine !== turn.current) return;
        busy.current = false;
        setFailed(true);
      });
  }, [queryKey, reloadOn, attempt, pageSize, show]);

  const loadMore = useCallback(() => {
    const { data: held, queryKey: key, fetchPage } = now.current;
    if (busy.current || !held || held.key !== key || held.items.length >= held.total) return;
    busy.current = true;
    const mine = turn.current;
    fetchPage(held.items.length, pageSize)
      .then((page) => {
        if (mine !== turn.current) return;
        busy.current = false;
        // A row added at the top since the last page would come round a second time.
        const seen = new Set(held.items.map((i) => i.id));
        const fresh = page.items.filter((i) => !seen.has(i.id));
        const items = [...held.items, ...fresh];
        show({ key, items, total: fresh.length ? page.total : items.length });
      })
      .catch(() => {
        if (mine !== turn.current) return;
        busy.current = false;
        setFailed(true);
      });
  }, [pageSize, show]);

  return {
    items: data?.items ?? [],
    total: data?.total ?? 0,
    /** False until the first answer: "nothing here" is not said before it is known. */
    ready: data !== null,
    failed,
    loadMore,
    retry: () => setAttempt((a) => a + 1),
  };
}
