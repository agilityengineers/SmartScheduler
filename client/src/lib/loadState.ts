/**
 * What a data-backed screen should show.
 *
 * The rule the Contacts, Bookings and Analytics pages broke: a failed request
 * is not an empty result. "No bookings yet" is only true when the server
 * answered and the answer was empty; when the request failed, the screen has
 * to say so and offer to try again.
 */
export type LoadState = 'loading' | 'error' | 'empty' | 'ready';

export interface LoadInput<T> {
  isLoading: boolean;
  isError: boolean;
  data: T | undefined | null;
  /** Whether a successfully loaded value counts as "nothing to show". */
  isEmpty?: (data: T) => boolean;
}

export function loadState<T>({ isLoading, isError, data, isEmpty }: LoadInput<T>): LoadState {
  // An error wins over everything, including data left over from an earlier
  // successful load: stale numbers presented as current are their own bug.
  if (isError) return 'error';
  if (isLoading) return 'loading';
  // No error and no data (a disabled query, say): nothing to show yet.
  if (data === undefined || data === null) return 'empty';

  const empty = isEmpty ? isEmpty(data) : Array.isArray(data) && data.length === 0;
  return empty ? 'empty' : 'ready';
}

/** The sentence to show for a failed load. */
export function describeLoadError(error: unknown, what: string): string {
  const detail = error instanceof Error && error.message ? error.message : '';
  // Raw status lines ("500: Internal Server Error") are not for users.
  const readable = detail && !/^\d{3}:/.test(detail) ? detail : '';
  return readable || `We couldn't load ${what}. Please try again.`;
}

/**
 * Fetches JSON and throws on any non-2xx answer, so the caller's error state
 * is reached. (The Bookings page used to turn every failure into `[]`.)
 */
export async function fetchJsonOrThrow<T>(
  url: string,
  fetcher: typeof fetch = fetch
): Promise<T> {
  const res = await fetcher(url, { credentials: 'include' });
  if (!res.ok) {
    let message = '';
    let requestId: string | undefined;
    try {
      const body = await res.json();
      if (typeof body?.message === 'string') message = body.message;
      if (typeof body?.requestId === 'string') requestId = body.requestId;
    } catch {
      // not JSON: fall through to the generic text
    }
    const reference = requestId && res.status >= 500 ? ` (Reference: ${requestId.slice(0, 8)})` : '';
    const error = new Error(`${message || `Request failed (${res.status})`}${reference}`);
    (error as any).status = res.status;
    (error as any).requestId = requestId;
    throw error;
  }
  return res.json();
}
