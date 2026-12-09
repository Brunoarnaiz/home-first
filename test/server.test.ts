// The node:http adapter: a real server on a free port of 127.0.0.1, spoken to with fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, type AddressInfo } from 'node:net';
import { createHomeServer, drain, type ServerOptions } from '../src/server.ts';

const sleep = (ms: number) => new Promise(ok => setTimeout(ok, ms));

async function start(options: ServerOptions) {
  const { server, active } = createHomeServer(options);
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, active, base, close: () => drain(server, active, 0) };
}

// An SSE stream that sends `events` `gap` ms apart; `onCancel` if the client cuts it.
function sse(events: string[], gap: number, onCancel?: () => void, endless = false): Response {
  const encoder = new TextEncoder();
  let stopped = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const e of events) {
        if (stopped) return;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: e })}\n\n`));
        await sleep(gap);
      }
      if (!endless && !stopped) controller.close();
    },
    cancel() { stopped = true; onCancel?.(); },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}

test('health answers, and any other path is a 404 a browser can read', async t => {
  const s = await start({ handler: async () => new Response('never') });
  t.after(s.close);
  const health = await fetch(`${s.base}/health`);
  assert.deepEqual([health.status, await health.json()], [200, { ok: true, active: 0 }]);
  const other = await fetch(`${s.base}/somewhere`, { method: 'POST' });
  assert.equal(other.status, 404);
  assert.equal(other.headers.get('access-control-allow-origin'), '*');
  assert.equal((await other.json()).error.code, 'NOT_FOUND');
});

test('the handler gets method, headers and body; hop-by-hop headers are dropped', async t => {
  let seen: { method: string; body: string; auth: string | null; host: string | null } | undefined;
  const s = await start({
    handler: async req => {
      seen = { method: req.method, body: await req.text(), auth: req.headers.get('authorization'), host: req.headers.get('host') };
      return new Response('ok', { status: 201 });
    },
  });
  t.after(s.close);
  const r = await fetch(`${s.base}/agent?x=1`, { method: 'POST', body: 'hello', headers: { Authorization: 'Bearer t' } });
  assert.deepEqual([r.status, await r.text()], [201, 'ok']);
  assert.deepEqual(seen, { method: 'POST', body: 'hello', auth: 'Bearer t', host: null });
});

test('OPTIONS goes to the handler without taking a slot', async t => {
  const s = await start({ handler: async () => new Response(null, { status: 204 }), maxActive: 0 });
  t.after(s.close);
  const r = await fetch(`${s.base}/agent`, { method: 'OPTIONS' });
  assert.equal(r.status, 204);
});

test('streaming: events arrive as they are produced, with heartbeats in the silences', async t => {
  const arrivals: number[] = [];
  const s = await start({ handler: async () => sse(['one', 'two'], 150), heartbeatMs: 40 });
  t.after(s.close);
  const started = Date.now();
  const r = await fetch(`${s.base}/agent`, { method: 'POST', body: '{}' });
  assert.equal(r.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = r.body!.getReader(), dec = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = dec.decode(value, { stream: true });
    if (chunk.includes('"type":"')) arrivals.push(Date.now() - started);
    text += chunk;
  }
  assert.match(text, /"type":"one"[\s\S]*"type":"two"/);
  assert.match(text, /^: heartbeat$/m, 'an SSE comment while nothing else is sent');
  assert.ok(arrivals[0] < 100, `the first event does not wait for the second (${arrivals[0]} ms)`);
});

test('if the client disconnects, the handler is aborted and its stream cancelled', async t => {
  let cancelled = false, aborted = false;
  const s = await start({
    handler: async req => {
      req.signal.addEventListener('abort', () => { aborted = true; });
      return sse(['one', 'two', 'three'], 100, () => { cancelled = true; }, true);
    },
  });
  t.after(s.close);
  const cut = new AbortController();
  const r = await fetch(`${s.base}/agent`, { method: 'POST', body: '{}', signal: cut.signal });
  await r.body!.getReader().read();
  cut.abort();
  for (let i = 0; i < 50 && !(cancelled && aborted); i++) await sleep(20);
  assert.ok(cancelled, 'the response body is cancelled');
  assert.ok(aborted, 'and the request signal fires');
  for (let i = 0; i < 50 && s.active() > 0; i++) await sleep(20);
  assert.equal(s.active(), 0);
});

test('busy: with maxActive running, 503 BUSY; once they finish, it serves again', async t => {
  const s = await start({ handler: async () => sse(['one', 'two'], 200), maxActive: 1 });
  t.after(s.close);
  const first = fetch(`${s.base}/agent`, { method: 'POST', body: '{}' }).then(r => r.text());
  await sleep(50);
  const second = await fetch(`${s.base}/agent`, { method: 'POST', body: '{}' });
  assert.deepEqual([second.status, (await second.json()).error.code], [503, 'BUSY']);
  assert.match(await first, /"type":"two"/);
  const third = await fetch(`${s.base}/agent`, { method: 'POST', body: '{}' });
  assert.equal(third.status, 200);
  await third.text();
});

test('a body too large is 503 (the cloud may take it); a handler that throws is 500 and the server lives on', async t => {
  const s = await start({
    handler: async req => { if ((await req.text()).includes('boom')) throw new Error('boom'); return new Response('ok'); },
    maxBodyBytes: 100,
  });
  t.after(s.close);
  const big = await fetch(`${s.base}/agent`, { method: 'POST', body: 'x'.repeat(1000) });
  assert.deepEqual([big.status, (await big.json()).error.code], [503, 'TOO_LARGE']);
  const broken = await fetch(`${s.base}/agent`, { method: 'POST', body: 'boom' });
  assert.deepEqual([broken.status, (await broken.json()).error.code], [500, 'SERVER']);
  const fine = await fetch(`${s.base}/agent`, { method: 'POST', body: 'hi' });
  assert.deepEqual([fine.status, await fine.text()], [200, 'ok']);
});

test('a body that never finishes arriving is 408 and frees its place', async t => {
  let called = false;
  const s = await start({ handler: async () => { called = true; return new Response('ok'); }, bodyTimeoutMs: 100 });
  t.after(s.close);
  const { port } = new URL(s.base);
  const socket = connect(Number(port), '127.0.0.1');
  await new Promise(ok => socket.once('connect', ok));
  socket.write('POST /agent HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\nonly a bit');
  const reply = await new Promise<string>(ok => socket.once('data', d => ok(d.toString())));
  socket.destroy();
  assert.match(reply, /^HTTP\/1\.1 408/);
  assert.equal(called, false);
});

test('auth runs before the body is read: denied → 401, provider down → 503 (the client falls back)', async t => {
  const s = await start({
    handler: async () => new Response('ok'),
    auth: async headers => {
      const token = headers.get('authorization');
      return token === 'Bearer good' ? 'ok' : token === 'Bearer flaky' ? 'error' : 'denied';
    },
  });
  t.after(s.close);
  const none = await fetch(`${s.base}/agent`, { method: 'POST', body: '{}' });
  assert.deepEqual([none.status, (await none.json()).error.code], [401, 'AUTH']);
  const flaky = await fetch(`${s.base}/agent`, { method: 'POST', body: '{}', headers: { Authorization: 'Bearer flaky' } });
  assert.deepEqual([flaky.status, (await flaky.json()).error.code], [503, 'AUTH_UNAVAILABLE']);
  const good = await fetch(`${s.base}/agent`, { method: 'POST', body: '{}', headers: { Authorization: 'Bearer good' } });
  assert.deepEqual([good.status, await good.text()], [200, 'ok']);
});

test('drain waits for running turns, then refuses new connections', async () => {
  const s = await start({ handler: async () => sse(['one', 'two', 'three'], 100) });
  const turn = fetch(`${s.base}/agent`, { method: 'POST', body: '{}' }).then(r => r.text());
  await sleep(50);
  await drain(s.server, s.active, 5_000);
  assert.match(await turn, /"type":"three"/, 'the running turn finished');
  await assert.rejects(fetch(`${s.base}/health`));
});
