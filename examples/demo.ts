// Everything on localhost: a "home" server, a "cloud" server, and the client
// in between. Each scenario breaks home in a different way.
//
//   npm run demo
import { createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { failover, type Target } from '../src/client.ts';
import { createHomeServer, drain, type ServerOptions } from '../src/server.ts';
import { fakeAgent, readEvents } from './agent.ts';

const FIRST_BYTE_MS = 2_000;   // 15 s by default; shorter so the demo doesn't drag
const tty = process.stdout.isTTY;
const paint = (code: number) => (s: string) => tty ? `\x1b[${code}m${s}\x1b[0m` : s;
const dim = paint(2), green = paint(32), yellow = paint(33), bold = paint(1), cyan = paint(36);

async function listen(server: Server | TcpServer): Promise<string> {
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function startAgent(where: string, extra: Partial<ServerOptions> = {}) {
  const home = createHomeServer({ handler: fakeAgent({ where, stepMs: 150 }), ...extra });
  const url = await listen(home.server);
  return { ...home, url, stop: () => drain(home.server, home.active, 0) };
}

const cloud = await startAgent('cloud');

async function scenario(title: string, homeUrl: string, client = makeClient(homeUrl)) {
  console.log(`\n${bold(title)}`);
  for (const { name, until } of client.skipped()) {
    console.log(`  ${dim(`· ${name} skipped without trying, back in ${Math.round((until - Date.now()) / 60_000)} min`)}`);
  }
  const started = Date.now();
  const { response, target } = await client.send('/agent', {
    method: 'POST', body: JSON.stringify({ message: 'explain eigenvalues' }),
    headers: { 'Content-Type': 'application/json' },
  });
  const events = await readEvents(response);
  const ms = Date.now() - started;
  const colour = target.name === 'home' ? green : cyan;
  console.log(`  ${colour('✓')} served by ${colour(bold(target.name))} ${dim(`· ${events.length} events · ${ms} ms`)}`);
  return client;
}

function makeClient(homeUrl: string) {
  const targets: Target[] = [{ name: 'home', url: homeUrl }, { name: 'cloud', url: cloud.url }];
  return failover({
    targets, firstByteMs: FIRST_BYTE_MS,
    onFallback: (from, reason) =>
      console.log(`  ${yellow('↪')} ${from.name}: ${yellow(reason)} ${dim('→ trying cloud, skipping home for 5 min')}`),
  });
}

console.log(dim(`home-first demo · cloud at ${cloud.url} · first-byte timeout ${FIRST_BYTE_MS / 1000} s`));

// 1. Home is up.
const home = await startAgent('home');
await scenario('1. home is up', home.url);

// 2. Home is full: one slot, already taken by a long turn.
const full = await startAgent('home', { maxActive: 1 });
const longTurn = fetch(`${full.url}/agent`, { method: 'POST', body: '{}' }).then(r => r.text());
await new Promise(ok => setTimeout(ok, 50));
await scenario('2. home is busy (its only slot is taken)', full.url);
await longTurn;

// 3. Home is off: nothing listens on its port.
const off = await startAgent('home');
const offUrl = off.url;
await off.stop();
const afterOff = await scenario('3. home is off', offUrl);

// 4. Same client, right after: home is skipped without trying it.
await scenario('4. next request, same client', offUrl, afterOff);

// 5. Home accepts the connection and then hangs.
const hung = createTcpServer(() => {});
const hungUrl = await listen(hung);
await scenario('5. home accepts the connection and hangs', hungUrl);

hung.close();
await Promise.all([home.stop(), full.stop(), cloud.stop()]);
console.log();
process.exit(0);
