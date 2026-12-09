# home-first

Run long AI agent turns on a machine you own. When it can't answer, the same request goes to serverless, automatically.

```
                         ┌──────────────────────────────┐
             try first   │  home server (old laptop)    │   no time limit
          ┌─────────────►│  node:http + systemd         │   a turn lasts what it lasts
          │              │  behind Tailscale Funnel     │
 client ──┤              └──────────────────────────────┘
          │  can't connect / 502-504 / no headers in 15 s
          │              ┌──────────────────────────────┐
          └─────────────►│  serverless (edge function)  │   same handler, same code
             fallback    │  always there                │   home skipped for 5 min
                         └──────────────────────────────┘
```

## Why I built it

I run an AI tutor over my university notes. Its agent loop lived in a serverless edge function. That's great until a turn gets long: on Supabase Edge Functions, **every worker is dropped about 200 s after it boots** (`EarlyDrop` in the logs), whatever it is doing. Long jobs, like sorting the exercises of six past exams, had to be chopped into pieces that resumed each other. Even then, one request landed on a worker that was already 91 s old and died halfway through a step.

I had an old laptop at home doing nothing. So the same handler now also runs there, under `node:http`, where a request lasts as long as the work does. The catch is that a laptop at home goes down: power cuts, Wi-Fi, me rebooting it. So the client always tries home first, and falls back to the edge function when home can't answer. Users never notice which one served them.

This repo is that plumbing, pulled out of my project and made generic:

- **`src/server.ts`**: serves any Web-standard handler (`(req: Request) => Promise<Response>`, the same function you deploy to Supabase, Deno, Cloudflare or Vercel) from Node, with what a long-lived agent server needs: SSE heartbeats, a concurrency cap, auth and body limits checked *before* a slot is taken, cancellation when the client leaves, and graceful drain on SIGTERM.
- **`src/client.ts`**: the failover client, a tiny circuit breaker. It tries targets in order and skips one that failed for a while.
- **`src/auth.ts`**: rejects strangers before reading their body, with a short cache, so a multi-step turn doesn't hit your auth provider on every step.
- **`deploy/`**: a systemd unit that scores **1.4 (OK)** on `systemd-analyze security`, plus a deploy script that runs the tests *on the server, as the service user* before switching, and rolls back if the new version doesn't come up.

No runtime dependencies. Node ≥ 22.18 runs the TypeScript directly. It's three small files: copy `src/` into your project and own it. (Node doesn't strip types inside `node_modules`, so it isn't an npm package.)

## See it

```bash
npm install
npm run demo
```

```
home-first demo · cloud at http://127.0.0.1:39583 · first-byte timeout 2 s

1. home is up
  ✓ served by home · 3 events · 464 ms

2. home is busy (its only slot is taken)
  ↪ home: HTTP 503 → trying cloud, skipping home for 5 min
  ✓ served by cloud · 3 events · 460 ms

3. home is off
  ↪ home: connection failed → trying cloud, skipping home for 5 min
  ✓ served by cloud · 3 events · 459 ms

4. next request, same client
  · home skipped without trying, back in 5 min
  ✓ served by cloud · 3 events · 457 ms

5. home accepts the connection and hangs
  ↪ home: no response in 2 s → trying cloud, skipping home for 5 min
  ✓ served by cloud · 3 events · 2457 ms
```

## Use it

**On the home server**, wrap the handler you already deploy to serverless:

```ts
import { cachedAuth, createHomeServer, drain, remoteAuth } from './home-first/index.ts';
import { handler } from './my-agent.ts';   // (req: Request) => Promise<Response>

const { server, active } = createHomeServer({
  handler,
  auth: cachedAuth(remoteAuth({ url: `${SUPABASE_URL}/auth/v1/user`, forward: ['authorization', 'apikey'] })),
  maxActive: 16,
});
server.listen(8787, '127.0.0.1');
process.once('SIGTERM', async () => { await drain(server, active, 45_000); process.exit(0); });
```

**In the client** (browser, CLI, another service):

```ts
import { failover } from './home-first/client.ts';   // the client needs only this file

const agent = failover({
  targets: [
    { name: 'home', url: 'https://my-box.tailnet-name.ts.net' },
    { name: 'cloud', url: `${SUPABASE_URL}/functions/v1` },
  ],
  onFallback: (from, why) => console.warn(`${from.name} can't answer (${why}), using the cloud`),
});

const { response, target } = await agent.send('/agent', {
  method: 'POST', body: JSON.stringify({ message }), headers: { Authorization: `Bearer ${jwt}` },
});
```

Both paths must be the same: the home server listens at `/agent`, so the cloud target's base URL ends where its own `/agent` begins.

### When does the client give up on home?

| Home… | What the client sees | What happens |
|---|---|---|
| is off, or the tunnel is down | connection error | cloud, home skipped 5 min |
| is full (`maxActive` turns running) | `503 BUSY` | cloud, home skipped 5 min |
| got a body over `maxBodyBytes` | `503 TOO_LARGE` | cloud |
| can't reach the auth provider | `503 AUTH_UNAVAILABLE` | cloud |
| the tunnel can't reach it | `502` / `504` | cloud |
| accepted the connection and hung | no headers in 15 s | cloud |
| answered anything else (`401`, `500`…) | that answer | returned as is: it's a real answer |
| — and the user pressed Stop | abort | error returned, **not** repeated in the cloud |

The 15 s only covers the time to the first **headers**. A streamed turn sends its headers at once, so after that it can run for half an hour. For requests that do paid work *before* answering (a summary that calls the model and then replies with JSON), pass `firstByteTimeout: false`. Cutting those short and repeating them in the cloud would pay for them twice.

## Deploy to your own box

What I use: an old laptop with Ubuntu, [Tailscale](https://tailscale.com), and this repo's `deploy/`.

1. **Secrets.** On the server, create `/etc/home-first/home-first.env` from [`deploy/env.example`](deploy/env.example), owned by root, mode 0600. Use the *same* secrets as your serverless deployment, so both behave identically.
2. **Deploy** from your machine. It always deploys a committed ref, never your working tree:
   ```bash
   DEPLOY_HOST=me@my-box bash deploy/deploy.sh            # origin/main
   ```
   It installs the new version next to the running one and runs `npm test` there, as the service user. Only then does it switch the `current` symlink and restart. If `/health` doesn't answer within 20 s, it switches back.
3. **Expose only that port** with Tailscale Funnel, on the server:
   ```bash
   sudo tailscale funnel --bg --https=443 http://127.0.0.1:8787
   curl https://my-box.<tailnet>.ts.net/health        # {"ok":true,"active":0}
   ```
   Funnel publishes that one port over HTTPS. ssh, your other services and your other machines stay private. Whoever comes in through Funnel does not join your tailnet.

Day to day:

```bash
systemctl status home-first
journalctl -u home-first -f                      # one line per request, no user data
sudo tailscale funnel --https=443 off            # take it off the internet: clients just use the cloud
```

### What the unit locks down

| | |
|---|---|
| User | its own system user, no home, no shell. It can't read `/home`, so not your other projects' `.env` files either |
| Code | `/opt/home-first/<commit>`, owned by root, read-only for the service |
| Secrets | `/etc/home-first/home-first.env`, root 0600, read by systemd before dropping privileges |
| Network | `IPAddressDeny` for your LAN **and your tailnet** (`100.64.0.0/10`). It only reaches the internet and `127.0.0.1`. If someone found a hole in the agent, they couldn't pivot to your other machines |
| Kernel & fs | `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, `NoNewPrivileges`, no capabilities, syscall filter |
| Resources | 2 GB of memory, 256 tasks, 16 concurrent turns, 20 MB bodies |

## Things I learned the hard way

- **Proxies kill silent streams.** A model can think for over a minute without sending a token, and something between you and the client will decide the connection is dead. The server writes an SSE comment (`: heartbeat`) after 20 s of silence. Clients ignore it.
- **Take the slot after auth, not before.** The server is on the internet. If a slot were taken on connect, anyone could fill all 16 with slow uploads. Auth and the full body come first, with their own limit (`4 × maxActive` connections in that stage).
- **"Auth provider down" is not "you're logged out".** It answers 503, so the client falls back, instead of 401, which would sign the user out.
- **Don't retry what the user cancelled.** If they hit Stop while home was slow, the abort must not turn into "home failed, try the cloud".
- **Inside your own tailnet, Chrome asks first.** From a device on the tailnet, MagicDNS resolves `my-box.<tailnet>.ts.net` to its `100.x` address. Chrome then treats a public page calling it as a request to the local network and blocks it until you allow it (Local Network Access). With the permission, it goes straight to home. Without it, the client just falls back. Your users aren't on your tailnet, so they go through Funnel and never see this.
- **The hostname is public.** Funnel's HTTPS certificates show up in Certificate Transparency logs, so assume people can find `my-box.<tailnet>.ts.net`. That's why there's auth before anything else.

## Tests

```bash
npm test          # 26 tests: server, failover client, auth
npm run typecheck
```

The server tests start real servers on free ports and talk to them with `fetch`, including a raw socket that sends half a body. The client tests use a scripted `fetch` and a fake clock.

## License

MIT
