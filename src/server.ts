// Serve a Web-standard handler — `(req: Request) => Promise<Response>`, the same
// function you deploy to a serverless/edge platform — from a long-lived Node
// process on a machine you own.
//
// Why: serverless workers have a wall-clock limit (on Supabase Edge Functions,
// every worker is dropped ~200 s after it boots). A long AI agent turn has to be
// chopped into pieces there. On a home server a request lasts as long as the
// work does.
//
// What this adds on top of node:http:
//   - SSE heartbeats, so proxies in the middle (Tailscale Funnel, Cloudflare…)
//     don't kill a stream while the model is thinking in silence;
//   - a cap on concurrent requests (503 above it, so the client falls back);
//   - auth and body limits checked BEFORE a slot is taken;
//   - client disconnect → the handler's `req.signal` aborts;
//   - graceful drain for systemd's SIGTERM.
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export type AuthResult = 'ok' | 'denied' | 'error';

export type ServerOptions = {
  handler: (req: Request) => Promise<Response>;
  /** Where the handler lives. Anything else is 404. Default `/agent`. */
  path?: string;
  /** GET here returns `{ ok: true, active }`. Default `/health`. */
  healthPath?: string;
  /** Write an SSE comment (`: heartbeat`) after this long without output. Default 20 s. */
  heartbeatMs?: number;
  /** Concurrent POSTs. Above it: 503 BUSY, which the client takes as "go to the cloud". Default 16. */
  maxActive?: number;
  /** Larger bodies get 503 TOO_LARGE (the cloud may still take them). Default 20 MiB. */
  maxBodyBytes?: number;
  /** How long the whole body may take to arrive. Default 60 s. */
  bodyTimeoutMs?: number;
  /** Who may use a slot. Without it, everyone (tests, demos). */
  auth?: (headers: Headers, signal: AbortSignal) => Promise<AuthResult>;
  /** Headers added to the server's own JSON replies (errors, health), so a browser can read them. */
  cors?: Record<string, string>;
  log?: (line: string) => void;
};

export type HomeServer = { server: Server; active: () => number };

// Headers that belong to this hop, not to the request.
const HOP_BY_HOP = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'content-length',
                            'proxy-connection', 'te', 'trailer']);

export function createHomeServer(options: ServerOptions): HomeServer {
  const path = options.path ?? '/agent';
  const healthPath = options.healthPath ?? '/health';
  const heartbeat = options.heartbeatMs ?? 20_000;
  const max = options.maxActive ?? 16;
  const maxBytes = options.maxBodyBytes ?? 20 * 1024 * 1024;
  const bodyMs = options.bodyTimeoutMs ?? 60_000;
  const auth = options.auth ?? (async () => 'ok' as const);
  const cors = options.cors ?? { 'Access-Control-Allow-Origin': '*' };
  const log = options.log ?? (() => {});
  let active = 0;
  let entering = 0;   // not authenticated yet, or body still arriving

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };

  const server = createServer(async (req, res) => {
    const started = Date.now();
    const route = (req.url ?? '/').split('?')[0];
    res.on('finish', () => log(`${req.method} ${route} ${res.statusCode} ${Date.now() - started} ms`));
    // The client went away (closed the tab, hit Esc): abort the handler.
    const disconnect = new AbortController();
    res.on('close', () => { if (!res.writableFinished) disconnect.abort(); });

    if (req.method === 'GET' && route === healthPath) return json(res, 200, { ok: true, active });

    // Refused without reading the body: don't reuse the connection.
    const refuse = (status: number, code: string, message: string) => {
      res.setHeader('Connection', 'close');
      res.on('finish', () => setTimeout(() => req.destroy(), 1_000).unref());
      req.resume();
      json(res, status, { error: { code, message } });
    };
    if (route !== path) return refuse(404, 'NOT_FOUND', `The agent is at ${path}.`);

    // OPTIONS, GET…: nothing to read, no slot taken. The handler answers them.
    const isWork = req.method === 'POST';
    const busy = () => refuse(503, 'BUSY', 'The home server is busy.');
    try {
      let body: Buffer | null = null;
      if (isWork) {
        // A slot is only taken once the caller is authenticated and the whole
        // body is here: from the internet, anyone could otherwise fill them.
        if (active >= max || entering >= max * 4) return busy();
        entering += 1;
        try {
          const who = await auth(forwardHeaders(req), disconnect.signal);
          if (who === 'denied') return refuse(401, 'AUTH', 'Not signed in.');
          if (who === 'error') return refuse(503, 'AUTH_UNAVAILABLE', 'The home server cannot check the session.');
          const read = await readBody(req, maxBytes, bodyMs);
          if (read === 'too-large') return refuse(503, 'TOO_LARGE', 'Request too large for the home server.');
          if (read === 'too-slow') return refuse(408, 'BODY_TIMEOUT', 'The request took too long to arrive.');
          body = read;
        } finally {
          entering -= 1;
        }
        if (disconnect.signal.aborted) return;
        if (active >= max) return busy();
        active += 1;
      }
      try {
        const response = await options.handler(new Request(`http://127.0.0.1${req.url}`, {
          method: req.method, headers: forwardHeaders(req), body: body && new Uint8Array(body),
          signal: disconnect.signal,
        }));
        await pipe(res, response, heartbeat);
      } finally {
        if (isWork) active -= 1;
      }
    } catch (error) {
      if (disconnect.signal.aborted) return;   // the client left: not a failure
      log(`error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      if (!res.headersSent) json(res, 500, { error: { code: 'SERVER', message: 'The home server failed.' } });
      else res.destroy();
    }
  });
  // A turn may take many minutes: no limit on the response. Receiving the
  // request does have one (headers here, body above).
  server.requestTimeout = 0;
  server.headersTimeout = 30_000;
  server.timeout = 0;
  return { server, active: () => active };
}

/**
 * Stop accepting requests and wait for the running ones, `ms` at most. Whatever
 * is left gets cut; a client that saves progress can resume elsewhere.
 */
export async function drain(server: Server, active: () => number, ms: number): Promise<void> {
  server.close();
  server.closeIdleConnections();
  const until = Date.now() + ms;
  while (active() > 0 && Date.now() < until) await new Promise(ok => setTimeout(ok, 200));
  server.closeAllConnections();
}

function forwardHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_BY_HOP.has(name)) continue;
    for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
  }
  return headers;
}

function readBody(req: IncomingMessage, max: number, ms: number): Promise<Buffer | 'too-large' | 'too-slow'> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const done = (then: () => void) => {
      clearTimeout(timer);
      req.off('data', onData); req.off('end', onEnd); req.off('close', onClose); req.off('error', onError);
      then();
    };
    const onData = (chunk: Buffer) => {
      total += chunk.length;
      if (total > max) done(() => resolve('too-large')); else chunks.push(chunk);
    };
    const onEnd = () => done(() => resolve(Buffer.concat(chunks)));
    const onClose = () => done(() => reject(new Error('connection closed before the request arrived')));
    const onError = (error: Error) => { req.on('error', () => {}); done(() => reject(error)); };
    const timer = setTimeout(() => done(() => resolve('too-slow')), ms);
    if (req.destroyed) return onClose();
    req.on('data', onData); req.on('end', onEnd); req.on('close', onClose); req.on('error', onError);
  });
}

async function pipe(res: ServerResponse, response: Response, heartbeat: number): Promise<void> {
  // The client left before we started answering.
  if (res.destroyed) { await response.body?.cancel().catch(() => {}); return; }
  response.headers.forEach((value, name) => res.setHeader(name, value));
  res.writeHead(response.status);
  if (!response.body) { res.end(); return; }
  const sse = (response.headers.get('content-type') ?? '').startsWith('text/event-stream');
  // Headers go out now: the client knows at once that home is answering
  // (that is what its first-byte timeout waits for).
  if (sse) res.flushHeaders();
  const reader = response.body.getReader();
  res.on('close', () => { if (!res.writableFinished) reader.cancel().catch(() => {}); });
  let lastWrite = Date.now();
  const ticker = sse ? setInterval(() => {
    if (Date.now() - lastWrite < heartbeat || res.destroyed) return;
    res.write(': heartbeat\n\n');
    lastWrite = Date.now();
  }, Math.max(10, Math.floor(heartbeat / 4))) : null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || res.destroyed) break;
      lastWrite = Date.now();
      if (!res.write(value)) await Promise.race([once(res, 'drain'), once(res, 'close')]);
    }
  } finally {
    if (ticker) clearInterval(ticker);
    if (res.destroyed) reader.cancel().catch(() => {});
    if (!res.destroyed) res.end();
  }
}
