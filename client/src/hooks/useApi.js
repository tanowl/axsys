import { useState, useEffect, useCallback, useRef } from 'react';

/**
 * Generic data-fetch hook.
 *
 * @param {() => Promise<any>} fetchFn  - API function to call
 * @param {any[]} deps                  - Re-fetch when these change
 * @param {{ skip?: boolean }} opts
 *
 * @returns {{ data, loading, error, refetch, setData }}
 *
 * Usage:
 *   const { data: persons, loading, error, refetch } = useApi(
 *     () => personsApi.list(),
 *     []
 *   );
 */
export function useApi(fetchFn, deps = [], { skip = false } = {}) {
  const [data,    setData]    = useState(undefined);
  const [loading, setLoading] = useState(!skip);
  const [error,   setError]   = useState(null);

  const fetchRef = useRef(fetchFn);
  fetchRef.current = fetchFn;

  // refetch({ quiet: true }) refreshes in the background: no loading state, so the screen keeps its scroll position.
  const fetch = useCallback(async (opts) => {
    const quiet = !!(opts && opts.quiet === true);
    if (!quiet) setLoading(true);
    setError(null);
    try {
      const result = await fetchRef.current();
      setData(result === null ? undefined : result);
    } catch (err) {
      setError(err.message || 'Request failed');
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []); // eslint-disable-line

  useEffect(() => {
    if (!skip) fetch();
  }, [...deps, skip]); // eslint-disable-line

  return { data, loading, error, refetch: fetch, setData };
}

/**
 * Mutation hook — wraps any API call with loading + error state.
 *
 * @returns [mutate, { loading, error }]
 *
 * Usage:
 *   const [save, { loading, error }] = useMutation();
 *   await save(() => personsApi.create(data));
 */
export function useMutation() {
  const [loading, setLoading] = useState(false);
  const [error,   setError]   = useState(null);

  const mutate = useCallback(async (fn) => {
    setLoading(true);
    setError(null);
    try {
      const result = await fn();
      return result;
    } catch (err) {
      const msg = err.message || 'Request failed';
      setError(msg);
      // Re-throw so callers using try/catch get the error
      throw err;
    } finally {
      setLoading(false);
    }
  }, []);

  return [mutate, { loading, error, clearError: () => setError(null) }];
}
