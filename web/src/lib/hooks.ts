import { useCallback, useEffect, useRef, useState } from "react";

export type Async<T> = { data: T | undefined; error: unknown; loading: boolean; reload: () => void };

/**
 * Load data once per `deps` change. With `pollMs`, reload on that interval while
 * `keepPolling(data)` says so (processing documents, running reports).
 */
export function useAsync<T>(
  load: () => Promise<T>,
  deps: unknown[],
  opts: { pollMs?: number; keepPolling?: (d: T) => boolean } = {},
): Async<T> {
  const [state, setState] = useState<{ data: T | undefined; error: unknown; loading: boolean }>({ data: undefined, error: null, loading: true });
  const [tick, setTick] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const optsRef = useRef(opts);
  optsRef.current = opts;

  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    const run = (first: boolean) => {
      if (first) setState((s) => ({ ...s, loading: true, error: null }));
      loadRef.current().then(
        (data) => {
          if (!alive) return;
          setState({ data, error: null, loading: false });
          const { pollMs, keepPolling } = optsRef.current;
          if (pollMs && (!keepPolling || keepPolling(data))) timer = window.setTimeout(() => run(false), pollMs);
        },
        (error: unknown) => {
          if (alive) setState((s) => ({ data: first ? undefined : s.data, error, loading: false }));
        },
      );
    };
    run(true);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, reload };
}

export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function useMedia(query: string): boolean {
  const [m, setM] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setM(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [query]);
  return m;
}

export function useDocumentTitle(title: string) {
  useEffect(() => {
    document.title = title ? `${title} · مكتبة` : "مكتبة";
  }, [title]);
}
