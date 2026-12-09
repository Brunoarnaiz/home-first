// Home first, cloud when home can't.
//
// Try the targets in order. A target that doesn't answer is skipped for a
// while (a small circuit breaker), and the SAME request goes to the next one.
// "Doesn't answer" means:
//   - the connection fails (home PC off, tunnel down);
//   - 502/503/504 (the tunnel can't reach it, or it said busy / too large);
//   - no response headers within `firstByteMs` (it accepted the connection
//     and hung).
// Once headers arrive the timer is gone: a streamed agent turn can then run
// for as long as it needs.
//
// The last target is the safety net: it is always tried and its answer (or
// error) is returned as is.

export type Target = { name: string; url: string };

export type FailoverOptions = {
  /** In priority order. The last one is never skipped. */
  targets: Target[];
  /** Time to response headers before giving up on a non-last target. Default 15 s. */
  firstByteMs?: number;
  /** How long a target that failed is skipped. Default 5 min. */
  cooldownMs?: number;
  /** Statuses that mean "this target can't take it, try the next one". Default 502, 503, 504. */
  retryOn?: number[];
  /** Called when a request moves on from `from`. */
  onFallback?: (from: Target, reason: string) => void;
  fetch?: typeof fetch;
  now?: () => number;
};

export type RequestOptions = Omit<RequestInit, 'body'> & {
  /** Sent again to each target, so it must be re-readable (no streams). */
  body?: string | ArrayBuffer | Uint8Array<ArrayBuffer> | URLSearchParams | null;
  /**
   * Wait up to `firstByteMs` for headers before falling back (default true).
   * Turn it off for requests that do paid work BEFORE answering (say, a
   * summary that calls the model and then replies with JSON): cutting those
   * short and repeating them elsewhere would pay twice.
   */
  firstByteTimeout?: boolean;
};

export type Served = { response: Response; target: Target };

export function failover(options: FailoverOptions) {
  if (options.targets.length === 0) throw new Error('failover: at least one target');
  const firstByteMs = options.firstByteMs ?? 15_000;
  const cooldownMs = options.cooldownMs ?? 5 * 60_000;
  const retryOn = new Set(options.retryOn ?? [502, 503, 504]);
  const request = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const downUntil = new Map<string, number>();

  const candidates = () => {
    const last = options.targets.at(-1)!;
    return options.targets.filter(t => t === last || (downUntil.get(t.name) ?? 0) <= now());
  };

  async function send(path: string, init: RequestOptions = {}): Promise<Served> {
    const { firstByteTimeout = true, signal, ...rest } = init;
    const list = candidates();
    for (let i = 0; ; i++) {
      const target = list[i];
      const last = i === list.length - 1;
      const url = target.url.replace(/\/+$/, '') + path;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      let attemptSignal = signal ?? undefined;
      if (!last && firstByteTimeout) {
        const cut = new AbortController();
        timer = setTimeout(() => { timedOut = true; cut.abort(); }, firstByteMs);
        attemptSignal = signal ? AbortSignal.any([signal, cut.signal]) : cut.signal;
      }
      const moveOn = (reason: string) => {
        downUntil.set(target.name, now() + cooldownMs);
        options.onFallback?.(target, reason);
      };
      try {
        const response = await request(url, { ...rest, signal: attemptSignal });
        clearTimeout(timer);
        if (!last && retryOn.has(response.status)) {
          await response.body?.cancel().catch(() => {});
          moveOn(`HTTP ${response.status}`);
          continue;
        }
        return { response, target };
      } catch (error) {
        clearTimeout(timer);
        // The user cancelled: don't repeat their request somewhere else.
        if (last || signal?.aborted) throw error;
        moveOn(timedOut ? `no response in ${firstByteMs / 1000} s` : 'connection failed');
      }
    }
  }

  return {
    send,
    /** Targets currently skipped, and until when. */
    skipped: () => options.targets
      .filter(t => (downUntil.get(t.name) ?? 0) > now())
      .map(t => ({ name: t.name, until: downUntil.get(t.name)! })),
    /** Forget every failure (say, after the user fixed home). */
    reset: () => downUntil.clear(),
  };
}
