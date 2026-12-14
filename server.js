'use strict';

// Local OpenRouter failover proxy.
// OpenCode points its native `openrouter` provider at http://127.0.0.1:8787/v1.
// This process holds multiple keys and retries with another key when the active
// one is rate limited, out of credits, errors, or times out. It honors the
// Retry-After / X-RateLimit-Reset headers OpenRouter returns, so a key whose
// daily free-model quota is exhausted is not retried every minute.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

const DIR = __dirname;
const SECRETS_DIR = path.join(DIR, '..', 'secrets');
const HOST = process.env.FAILOVER_HOST || '127.0.0.1';
const PORT = Number(process.env.FAILOVER_PORT || 8787);
const UPSTREAM = process.env.FAILOVER_UPSTREAM || 'https://openrouter.ai/api/v1';
const LOG_FILE = process.env.FAILOVER_LOG || path.join(DIR, 'proxy.log');
const KEY_FILE_A = process.env.FAILOVER_KEY_1 || path.join(SECRETS_DIR, 'openrouter.key');
const KEY_FILE_B = process.env.FAILOVER_KEY_2 || path.join(SECRETS_DIR, 'openrouter2.key');
const TIMEOUT_MS = Number(process.env.FAILOVER_TIMEOUT_MS || 300000);
const COOLDOWN_429_MS = Number(process.env.FAILOVER_COOLDOWN_429_MS || 60000);
const COOLDOWN_AUTH_MS = Number(process.env.FAILOVER_COOLDOWN_AUTH_MS || 300000);
const COOLDOWN_ERROR_MS = Number(process.env.FAILOVER_COOLDOWN_ERROR_MS || 10000);
const COOLDOWN_MAX_MS = Number(process.env.FAILOVER_COOLDOWN_MAX_MS || String(6 * 60 * 60 * 1000));
const CONFIGURED_ATTEMPTS = Number(process.env.FAILOVER_MAX_ATTEMPTS || 0);
const MAX_BODY_BYTES = Number(process.env.FAILOVER_MAX_BODY_BYTES || String(64 * 1024 * 1024));

const UPSTREAM_BASE = UPSTREAM.endsWith('/') ? UPSTREAM : UPSTREAM + '/';

// ---------------------------------------------------------------------------
// Keys (openrouter.key = A, openrouter2.key = B, openrouter3.key = C, ...)
// ---------------------------------------------------------------------------

function readKey(file, envName) {
  const fromEnv = process.env[envName];
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw || /^(PASTE|REPLACE|YOUR|#)/i.test(raw)) return null;
    return raw.split(/\r?\n/)[0].trim() || null;
  } catch {
    return null;
  }
}

function keyDefinitions() {
  const definitions = [
    { label: 'A', file: KEY_FILE_A, env: 'OPENROUTER_API_KEY' },
    { label: 'B', file: KEY_FILE_B, env: 'OPENROUTER_API_KEY_2' },
  ];
  const seen = new Set(definitions.map((d) => d.label));
  try {
    for (const name of fs.readdirSync(SECRETS_DIR).sort()) {
      const match = /^openrouter(\d+)\.key$/i.exec(name);
      if (!match) continue;
      const index = Number(match[1]);
      if (index < 3) continue;
      const label = String.fromCharCode(64 + index);
      if (seen.has(label)) continue;
      seen.add(label);
      definitions.push({
        label,
        file: path.join(SECRETS_DIR, name),
        env: `OPENROUTER_API_KEY_${index}`,
      });
    }
  } catch {
    /* no extra keys */
  }
  return definitions;
}

function keys() {
  return keyDefinitions()
    .map((definition) => ({
      label: definition.label,
      value: readKey(definition.file, definition.env),
    }))
    .filter((entry) => entry.value);
}

// ---------------------------------------------------------------------------
// Cooldown state
// ---------------------------------------------------------------------------

const cooldown = new Map();
const failCount = new Map();
let lastGood = null;

function coolingMs(label) {
  return Math.max(0, (cooldown.get(label) || 0) - Date.now());
}

function isCooling(label) {
  return coolingMs(label) > 0;
}

function markCooldown(label, ms) {
  cooldown.set(label, Date.now() + ms);
}

function clearCooldown(label) {
  cooldown.delete(label);
  failCount.set(label, 0);
  lastGood = label;
}

function pickKey(attempted) {
  const available = keys();
  if (!available.length) return null;

  const candidates = available.filter((key) => !attempted.has(key.label));
  if (!candidates.length) {
    return available.slice().sort((a, b) => coolingMs(a.label) - coolingMs(b.label))[0];
  }

  const healthy = candidates.filter((key) => !isCooling(key.label));
  if (healthy.length) {
    return healthy.find((key) => key.label === lastGood) || healthy[0];
  }

  return candidates.slice().sort((a, b) => coolingMs(a.label) - coolingMs(b.label))[0];
}

function keyState(definition) {
  const until = cooldown.get(definition.label);
  return {
    label: definition.label,
    configured: Boolean(readKey(definition.file, definition.env)),
    failures: failCount.get(definition.label) || 0,
    coolingMs: coolingMs(definition.label),
    cooldownUntil: until && until > Date.now() ? new Date(until).toISOString() : null,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function log(...parts) {
  const line = `${new Date().toISOString()} | ${parts.join(' | ')}\n`;
  try {
    fs.appendFileSync(LOG_FILE, line);
  } catch {
    /* logging must never break a request */
  }
  process.stdout.write(line);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const HOP_HEADERS = new Set([
  'connection',
  'proxy-connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'proxy-authenticate',
  'proxy-authorization',
  'host',
  'content-length',
  'authorization',
]);

function requestHeaders(req, key) {
  const out = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (HOP_HEADERS.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  out.authorization = `Bearer ${key.value}`;
  return out;
}

function responseHeaders(headers) {
  const drop = new Set([
    'connection',
    'proxy-connection',
    'keep-alive',
    'transfer-encoding',
    'content-length',
    'content-encoding',
    'upgrade',
    'te',
    'trailer',
  ]);
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (drop.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  return out;
}

function mapPath(urlPath) {
  const queryAt = urlPath.indexOf('?');
  const pathname = queryAt === -1 ? urlPath : urlPath.slice(0, queryAt);
  const query = queryAt === -1 ? '' : urlPath.slice(queryAt);
  let relative = pathname;
  if (relative === '/v1') relative = '';
  else if (relative.startsWith('/v1/')) relative = relative.slice(4);
  relative = relative.replace(/^\/+/, '');
  return UPSTREAM_BASE + relative + query;
}

function shouldFailOver(status) {
  return status === 401 || status === 402 || status === 429 || (status >= 500 && status < 600);
}

function retryDelayMs(headers, status, label) {
  const count = (failCount.get(label) || 0) + 1;
  failCount.set(label, count);

  const get = (name) => {
    if (headers && typeof headers.get === 'function') return headers.get(name);
    return headers ? headers[name] : undefined;
  };

  const reset = get('x-ratelimit-reset');
  if (reset) {
    const epochMs = Number(reset);
    if (Number.isFinite(epochMs) && epochMs > 0) {
      return Math.max(1000, epochMs - Date.now());
    }
  }

  const retryAfter = get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.max(1000, seconds * 1000);
    const when = Date.parse(retryAfter);
    if (!Number.isNaN(when)) return Math.max(1000, when - Date.now());
  }

  const base =
    status === 429
      ? COOLDOWN_429_MS
      : status === 401 || status === 402
        ? COOLDOWN_AUTH_MS
        : COOLDOWN_ERROR_MS;
  return Math.min(base * Math.pow(2, count - 1), COOLDOWN_MAX_MS);
}

async function callUpstream(method, target, headers, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(target, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : body,
      signal: controller.signal,
      redirect: 'manual',
    });
    clearTimeout(timer);
    return response;
  } catch (error) {
    clearTimeout(timer);
    throw error;
  }
}

async function discard(response) {
  try {
    if (response.body) await response.arrayBuffer();
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const incoming = req.url || '/';

  if (incoming === '/health' || incoming.startsWith('/health?')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        {
          status: 'ok',
          upstream: UPSTREAM,
          lastSuccessfulKey: lastGood,
          keys: keyDefinitions().map(keyState),
        },
        null,
        2,
      ),
    );
    return;
  }

  let body;
  try {
    body = await readBody(req);
  } catch {
    res.writeHead(413, { 'content-type': 'text/plain' });
    res.end('failover proxy: request body too large');
    return;
  }

  const attemptLimit = Math.max(2, CONFIGURED_ATTEMPTS || keys().length || 1);
  const target = mapPath(incoming);
  const attempted = new Set();
  let lastStatus = 502;
  let lastText = 'failover proxy: all keys exhausted';
  let retryAfterSeconds = null;

  for (let attemptNo = 1; attemptNo <= attemptLimit; attemptNo += 1) {
    const key = pickKey(attempted);
    if (!key) {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('failover proxy: no API keys configured');
      return;
    }
    attempted.add(key.label);

    let upstreamRes;
    try {
      upstreamRes = await callUpstream(req.method, target, requestHeaders(req, key), body);
    } catch (error) {
      const delay = retryDelayMs(null, 502, key.label);
      log(
        `${req.method} ${incoming}`,
        `key=${key.label}`,
        `error=${error.name || 'Error'}`,
        `attempt=${attemptNo}`,
        `backoffMs=${Math.round(delay)}`,
      );
      markCooldown(key.label, delay);
      lastStatus = 502;
      lastText = 'failover proxy: upstream timeout or network error';
      continue;
    }

    const status = upstreamRes.status;
    if (!shouldFailOver(status)) {
      clearCooldown(key.label);
      log(`${req.method} ${incoming}`, `key=${key.label}`, `status=${status}`, `attempt=${attemptNo}`);
      res.writeHead(status, responseHeaders(upstreamRes.headers));
      if (upstreamRes.body) Readable.fromWeb(upstreamRes.body).pipe(res);
      else res.end();
      return;
    }

    const delay = retryDelayMs(upstreamRes.headers, status, key.label);
    markCooldown(key.label, delay);
    await discard(upstreamRes);
    const seconds = Math.ceil(delay / 1000);
    if (status === 429 && (retryAfterSeconds === null || seconds < retryAfterSeconds)) {
      retryAfterSeconds = seconds;
    }
    lastStatus = status;
    lastText = `failover proxy: key ${key.label} returned ${status}; backing off ${seconds}s`;
    log(
      `${req.method} ${incoming}`,
      `key=${key.label}`,
      `status=${status}`,
      `attempt=${attemptNo}`,
      `backoffMs=${Math.round(delay)}`,
    );
  }

  const headers = { 'content-type': 'text/plain' };
  if (retryAfterSeconds !== null) headers['retry-after'] = String(retryAfterSeconds);
  res.writeHead(lastStatus, headers);
  res.end(lastText);
});

server.on('clientError', (error, socket) => {
  if (socket.writable) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  }
  log('clientError', error.code || error.message);
});

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT} -> ${UPSTREAM}`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
