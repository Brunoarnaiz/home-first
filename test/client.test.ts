// The failover client, against a scripted fetch and a fake clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failover, type Target } from '../src/client.ts';

const targets: Target[] = [{ name: 'home', url: 'https://home.example/' }, { name: 'cloud', url: 'https://cloud.example' }];

type Behaviour = 'ok' | 'refused' | 'hang' | number;

// Each host answers according to `plan[host]`; every call is recorded.
function scripted(plan: Record<string, Behaviour>) {
  const calls: { url: string; body: unknown }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, body: init.body });
    const behaviour = plan[new URL(url).hostname.split('.')[0]];
    if (behaviour === 'refused') throw new TypeError('fetch failed');
    if (behaviour === 'hang') {
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
      });
    }
    const status = behaviour === 'ok' ? 200 : behaviour;
    return new Response(`from ${new URL(url).hostname}`, { status });
  }) as typeof fetch;
  return { fakeFetch, calls };
}

test('home answers: the request goes there and nowhere else', async () => {
  const { fakeFetch, calls } = scripted({ home: 'ok', cloud: 'ok' });
  const client = failover({ targets, fetch: fakeFetch });
  const { response, target } = await client.send('/agent', { method: 'POST', body: '{"q":1}' });
  assert.equal(target.name, 'home');
  assert.equal(await response.text(), 'from home.example');
  assert.deepEqual(calls.map(c => c.url), ['https://home.example/agent'], 'trailing slash on the base is fine');
});

test('home refuses the connection: the same request goes to the cloud, and home is skipped afterwards', async () => {
  const { fakeFetch, calls } = scripted({ home: 'refused', cloud: 'ok' });
  const reasons: string[] = [];
  const client = failover({ targets, fetch: fakeFetch, onFallback: (from, why) => reasons.push(`${from.name}: ${why}`) });
  const first = await client.send('/agent', { method: 'POST', body: 'same body' });
  assert.equal(first.target.name, 'cloud');
  assert.deepEqual(calls.map(c => c.body), ['same body', 'same body']);
  assert.deepEqual(reasons, ['home: connection failed']);

  const second = await client.send('/agent', { method: 'POST', body: 'x' });
  assert.equal(second.target.name, 'cloud');
  assert.equal(calls.length, 3, 'home was not tried again');
  assert.deepEqual(client.skipped().map(s => s.name), ['home']);
});

for (const status of [502, 503, 504]) {
  test(`home answers ${status}: fall back to the cloud`, async () => {
    const { fakeFetch } = scripted({ home: status, cloud: 'ok' });
    const reasons: string[] = [];
    const client = failover({ targets, fetch: fakeFetch, onFallback: (_, why) => reasons.push(why) });
    assert.equal((await client.send('/agent')).target.name, 'cloud');
    assert.deepEqual(reasons, [`HTTP ${status}`]);
  });
}

test('any other status from home is home\'s answer (401, 500…): no fallback', async () => {
  for (const status of [401, 429, 500]) {
    const { fakeFetch, calls } = scripted({ home: status, cloud: 'ok' });
    const { response, target } = await failover({ targets, fetch: fakeFetch }).send('/agent');
    assert.deepEqual([target.name, response.status, calls.length], ['home', status, 1]);
  }
});

test('home accepts but sends no headers within firstByteMs: fall back', async () => {
  const { fakeFetch } = scripted({ home: 'hang', cloud: 'ok' });
  const reasons: string[] = [];
  const client = failover({ targets, fetch: fakeFetch, firstByteMs: 50, onFallback: (_, why) => reasons.push(why) });
  const started = Date.now();
  const { target } = await client.send('/agent');
  assert.equal(target.name, 'cloud');
  assert.deepEqual(reasons, ['no response in 0.05 s']);
  assert.ok(Date.now() - started < 1_000);
});

test('firstByteTimeout: false waits for home as long as it takes (no paying twice)', async () => {
  let release!: () => void;
  const slow = (async () => {
    await new Promise<void>(ok => { release = ok; });
    return new Response('late but home');
  }) as unknown as typeof fetch;
  const client = failover({ targets, fetch: slow, firstByteMs: 20 });
  const pending = client.send('/summary', { method: 'POST', body: '{}', firstByteTimeout: false });
  setTimeout(() => release(), 100);
  const { response, target } = await pending;
  assert.deepEqual([target.name, await response.text()], ['home', 'late but home']);
});

test('the user cancels: the error comes back, nothing is repeated in the cloud', async () => {
  const { fakeFetch, calls } = scripted({ home: 'hang', cloud: 'ok' });
  const client = failover({ targets, fetch: fakeFetch, firstByteMs: 5_000 });
  const cancel = new AbortController();
  const pending = client.send('/agent', { signal: cancel.signal });
  setTimeout(() => cancel.abort(), 20);
  await assert.rejects(pending);
  assert.equal(calls.length, 1);
  assert.deepEqual(client.skipped(), [], 'and home is not blamed for it');
});

test('the last target is never skipped, and its errors are returned as they are', async () => {
  const { fakeFetch } = scripted({ home: 'refused', cloud: 503 });
  const client = failover({ targets, fetch: fakeFetch });
  const { response, target } = await client.send('/agent');
  assert.deepEqual([target.name, response.status], ['cloud', 503], 'cloud 503 is not retried anywhere');

  const down = scripted({ home: 'refused', cloud: 'refused' });
  await assert.rejects(failover({ targets, fetch: down.fakeFetch }).send('/agent'), /fetch failed/);
});

test('after cooldownMs, home is tried again; reset() forgets at once', async () => {
  let clock = 1_000;
  const plan: Record<string, Behaviour> = { home: 'refused', cloud: 'ok' };
  const { fakeFetch } = scripted(plan);
  const client = failover({ targets, fetch: fakeFetch, cooldownMs: 300_000, now: () => clock });
  await client.send('/agent');
  plan.home = 'ok';
  clock += 299_999;
  assert.equal((await client.send('/agent')).target.name, 'cloud');
  clock += 1;
  assert.equal((await client.send('/agent')).target.name, 'home');

  plan.home = 'refused';
  await client.send('/agent');
  plan.home = 'ok';
  client.reset();
  assert.equal((await client.send('/agent')).target.name, 'home');
});

test('three targets: each one that fails is skipped, in order', async () => {
  const three: Target[] = [{ name: 'home', url: 'https://home.x' }, { name: 'office', url: 'https://office.x' },
                           { name: 'cloud', url: 'https://cloud.x' }];
  const { fakeFetch, calls } = scripted({ home: 'refused', office: 502, cloud: 'ok' });
  const { target } = await failover({ targets: three, fetch: fakeFetch }).send('/agent');
  assert.equal(target.name, 'cloud');
  assert.deepEqual(calls.map(c => new URL(c.url).hostname), ['home.x', 'office.x', 'cloud.x']);
});

test('at least one target', () => {
  assert.throws(() => failover({ targets: [] }), /at least one target/);
});
