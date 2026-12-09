import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cachedAuth, remoteAuth, type AuthCheck } from '../src/auth.ts';

const never = new AbortController().signal;

test('remoteAuth: 2xx ok; 401/403 denied; 429, 5xx and network errors are "error", not the user\'s fault', async () => {
  const cases: [number | 'throw', string][] = [[200, 'ok'], [401, 'denied'], [403, 'denied'], [429, 'error'],
                                               [500, 'error'], [503, 'error'], ['throw', 'error']];
  for (const [answer, expected] of cases) {
    const check = remoteAuth({
      url: 'https://auth.example/user',
      fetch: (async () => { if (answer === 'throw') throw new TypeError('fetch failed'); return new Response('{}', { status: answer }); }) as typeof fetch,
    });
    assert.equal(await check(new Headers({ Authorization: 'Bearer t' }), never), expected, `answer ${answer}`);
  }
});

test('remoteAuth forwards only the listed headers, adds extraHeaders, and skips the call without credentials', async () => {
  const seen: Headers[] = [];
  const check = remoteAuth({
    url: 'https://project.supabase.co/auth/v1/user', forward: ['authorization', 'apikey'],
    extraHeaders: { apikey: 'public-key' },
    fetch: (async (_url: string, init: RequestInit = {}) => { seen.push(new Headers(init.headers)); return new Response('{}'); }) as typeof fetch,
  });
  assert.equal(await check(new Headers({ Authorization: 'Bearer t', Cookie: 'secret' }), never), 'ok');
  assert.deepEqual([seen[0].get('authorization'), seen[0].get('apikey'), seen[0].get('cookie')], ['Bearer t', 'public-key', null]);
  assert.equal(await check(new Headers(), never), 'denied');
  assert.equal(seen.length, 1);
});

test('cachedAuth remembers "ok" for ttlMs, per credential, and never caches failures', async () => {
  let clock = 0, calls = 0;
  let answer: 'ok' | 'denied' | 'error' = 'ok';
  const inner: AuthCheck = async () => { calls += 1; return answer; };
  const check = cachedAuth(inner, { ttlMs: 60_000, now: () => clock });
  const alice = new Headers({ Authorization: 'Bearer alice' });
  const bob = new Headers({ Authorization: 'Bearer bob' });

  assert.equal(await check(alice, never), 'ok');
  assert.equal(await check(alice, never), 'ok');
  assert.equal(calls, 1, 'second check from the cache');

  answer = 'denied';
  assert.equal(await check(bob, never), 'denied');
  assert.equal(await check(bob, never), 'denied');
  assert.equal(calls, 3, 'denials are not cached');

  clock = 60_001;
  assert.equal(await check(alice, never), 'denied', 'expired: asks again');
});
