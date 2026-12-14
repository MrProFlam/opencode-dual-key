# OpenRouter multi-key failover proxy

OpenCode's native `openrouter` provider points at this local proxy instead of
OpenRouter directly. The proxy holds several keys, uses the last successful one
as primary, and automatically retries with another key when the active one is
rate limited, out of credits, errors, or times out.

## Keys

Paste each key on the **first line** of these files (no quotes, no `Bearer `):

- `~/.config/opencode/secrets/openrouter.key` — key A (primary)
- `~/.config/opencode/secrets/openrouter2.key` — key B
- `~/.config/opencode/secrets/openrouter3.key` — key C (optional, and so on)

Alternatively set `OPENROUTER_API_KEY`, `OPENROUTER_API_KEY_2`, etc. Environment
variables take precedence over files. Keys are never written to `opencode.json`
or logged. New key files are picked up without a restart (read per request), but
restart the proxy to update the health listing immediately.

## Run

Enable always-on autostart (per-user logon entry, no admin needed; starts the
proxy hidden and auto-restarts it if it exits):

```powershell
powershell -ExecutionPolicy Bypass -File .\install-task.ps1
```

Remove it:

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall-task.ps1
```

Run manually instead:

```powershell
powershell -ExecutionPolicy Bypass -File .\start-proxy.ps1
```

## Failover behavior

- `429` — cooldown governed by OpenRouter's `X-RateLimit-Reset` or `Retry-After`
  header. With no header: 60s, doubling on each consecutive failure up to 6h.
- `401` / `402` — 5 min base, same exponential backoff. Use `Retry-After` when
  OpenRouter provides it (e.g. in-flight budget exhausted).
- `5xx` / timeout / network error — 10s base, exponential backoff.
- The last key that succeeded stays primary. A limited key is not re-probed every
  minute — it is only retried after its cooldown, and only when the current key
  fails.
- When all keys are exhausted the proxy returns the last status plus a
  `Retry-After` header so OpenCode backs off instead of hammering the API.
- Once a cooldown ends, that key becomes eligible again automatically.

## Important: OpenRouter free-model limits

Free model variants (IDs ending in `:free`) are capped per key:

| Credits ever purchased | Requests/minute | Requests/day |
| --- | --- | --- |
| Under 10 | 20 | 50 |
| 10 or more | 20 | 1000 |

Two keys therefore give roughly 100 free requests/day on the lower tier. If you
burn through both, no proxy can help — add more key files, buy at least 10
credits to raise the daily cap to 1000, or use paid model variants. See
<https://openrouter.ai/docs/api-reference/limits>.

## Check status

```powershell
Invoke-RestMethod http://127.0.0.1:8787/health
Get-Content .\proxy.log -Tail 20
```

`health` shows, per key, whether it is configured, its failure count, and when
its cooldown ends. It never shows key values.

A rotation looks like:

```
POST /v1/chat/completions | key=A | status=429 | attempt=1 | backoffMs=60000
POST /v1/chat/completions | key=B | status=200 | attempt=2
```

## Test (no real keys, no network)

```powershell
node .\test-proxy.js
```

## Configuration

All settings are optional environment variables:

| Variable | Default |
| --- | --- |
| `FAILOVER_PORT` | `8787` |
| `FAILOVER_HOST` | `127.0.0.1` |
| `FAILOVER_UPSTREAM` | `https://openrouter.ai/api/v1` |
| `FAILOVER_KEY_1` | `~/.config/opencode/secrets/openrouter.key` |
| `FAILOVER_KEY_2` | `~/.config/opencode/secrets/openrouter2.key` |
| `FAILOVER_TIMEOUT_MS` | `300000` |
| `FAILOVER_COOLDOWN_429_MS` | `60000` |
| `FAILOVER_COOLDOWN_AUTH_MS` | `300000` |
| `FAILOVER_COOLDOWN_ERROR_MS` | `10000` |
| `FAILOVER_COOLDOWN_MAX_MS` | `21600000` (6h) |
| `FAILOVER_MAX_ATTEMPTS` | number of configured keys |
| `FAILOVER_LOG` | `./proxy.log` |
