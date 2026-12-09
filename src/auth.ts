// Keep strangers from taking a slot on your home server.
//
// The server is reachable from the internet (that is the point of the
// tunnel), so it must reject requests without a valid session before reading
// their body. The handler checks the session again and decides WHO the user
// is; this only answers "is it anyone at all".
import { createHash } from 'node:crypto';
import type { AuthResult } from './server.ts';

export type AuthCheck = (headers: Headers, signal: AbortSignal) => Promise<AuthResult>;

export type RemoteAuthOptions = {
  /** An endpoint that answers 2xx for a valid session, e.g. `${SUPABASE_URL}/auth/v1/user`. */
  url: string;
  /** Request headers forwarded to it. Default `authorization`. */
  forward?: string[];
  /** Headers added to every check (say, a public API key). */
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
  fetch?: typeof fetch;
};

/**
 * Ask your auth provider. 2xx → ok; 429, 5xx or no answer → error (the
 * server replies 503 and the client falls back: it's not the user's fault);
 * anything else → denied. No credentials at all → denied without asking.
 */
export function remoteAuth(options: RemoteAuthOptions): AuthCheck {
  const forward = options.forward ?? ['authorization'];
  const request = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  return async (headers, signal) => {
    const sent = new Headers(options.extraHeaders);
    for (const name of forward) {
      const value = headers.get(name);
      if (value) sent.set(name, value);
    }
    if (!sent.get('authorization')) return 'denied';
    try {
      const r = await request(options.url, {
        headers: sent, signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      });
      await r.arrayBuffer();   // read it all, so the connection is reused
      if (r.status === 429 || r.status >= 500) return 'error';
      return r.ok ? 'ok' : 'denied';
    } catch {
      return 'error';
    }
  };
}

/**
 * Remember valid sessions for `ttlMs`, so a multi-step agent turn doesn't ask
 * the provider on every step. Only `ok` is cached; the key is a hash of the
 * credentials, never the token itself.
 */
export function cachedAuth(check: AuthCheck, { ttlMs = 60_000, maxEntries = 500, headers = ['authorization'],
                                               now = Date.now } = {}): AuthCheck {
  const valid = new Map<string, number>();
  return async (incoming, signal) => {
    const key = createHash('sha256').update(headers.map(h => incoming.get(h) ?? '').join('\n')).digest('base64');
    if ((valid.get(key) ?? 0) > now()) return 'ok';
    const result = await check(incoming, signal);
    if (result === 'ok') {
      if (valid.size >= maxEntries) valid.clear();
      valid.set(key, now() + ttlMs);
    }
    return result;
  };
}
