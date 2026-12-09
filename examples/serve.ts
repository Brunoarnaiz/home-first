// The entry point systemd runs (deploy/home-first.service). Swap `fakeAgent`
// for your real handler.
//
//   HOST=127.0.0.1 PORT=8787 node examples/serve.ts
//
// Optional: AUTH_URL (an endpoint that answers 2xx for a valid session, e.g.
// https://<project>.supabase.co/auth/v1/user), AUTH_FORWARD (request headers
// sent to it, default "authorization"), AUTH_API_KEY (sent as `apikey`),
// MAX_ACTIVE (default 16).
import { cachedAuth, remoteAuth } from '../src/auth.ts';
import { createHomeServer, drain } from '../src/server.ts';
import { fakeAgent } from './agent.ts';

const number = (value: string | undefined, fallback: number) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const log = (line: string) => console.log(line);
const auth = process.env.AUTH_URL
  ? cachedAuth(remoteAuth({
      url: process.env.AUTH_URL,
      forward: (process.env.AUTH_FORWARD ?? 'authorization').split(',').map(s => s.trim()),
      extraHeaders: process.env.AUTH_API_KEY ? { apikey: process.env.AUTH_API_KEY } : undefined,
    }))
  : undefined;
if (!auth) log('warning: no AUTH_URL, anyone who reaches this server can use it');

const { server, active } = createHomeServer({
  handler: fakeAgent({ where: 'home', stepMs: 1_000 }),
  auth,
  maxActive: number(process.env.MAX_ACTIVE, 16),
  log,
});
const host = process.env.HOST || '127.0.0.1';
const port = number(process.env.PORT, 8787);
server.listen(port, host, () => log(`listening on http://${host}:${port}/agent`));

// systemd stops with SIGTERM (TimeoutStopSec=60): running turns get 45 s.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    log(`${signal}: draining (${active()} running)`);
    await drain(server, active, 45_000);
    process.exit(0);
  });
}
