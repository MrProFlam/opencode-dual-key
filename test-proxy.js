'use strict';

// Self-contained failover test: starts a mock upstream that rejects key A with
// 429 and accepts key B, then verifies the proxy retries with B. Uses no real
// OpenRouter keys and makes no external network calls.

const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'failover-test-'));
const KEY_A = path.join(TMP, 'a.key');
const KEY_B = path.join(TMP, 'b.key');
fs.writeFileSync(KEY_A, 'test-key-A');
fs.writeFileSync(KEY_B, 'test-key-B');

const MOCK_PORT = 8790;
const PROXY_PORT = 8788;

const mock = http.createServer((req, res) => {
  const auth = req.headers.authorization || '';
  if (auth.includes('test-key-A')) {
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end('{"error":"mock rate limit"}');
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{"ok":true,"used":"B"}');
});

function request(port, urlPath, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: urlPath, method: 'POST', headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
      },
    );
    req.on('error', reject);
    req.end('{}');
  });
}

function waitFor(port) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 10000;
    const check = () => {
      const req = http.request({ host: '127.0.0.1', port, path: '/health', method: 'GET' }, (res) => {
        res.resume();
        res.on('end', () => resolve());
      });
      req.on('error', () => {
        if (Date.now() > deadline) reject(new Error('proxy did not start'));
        else setTimeout(check, 100);
      });
      req.end();
    };
    check();
  });
}

mock.listen(MOCK_PORT, '127.0.0.1', async () => {
  const proxy = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: {
      ...process.env,
      FAILOVER_HOST: '127.0.0.1',
      FAILOVER_PORT: String(PROXY_PORT),
      FAILOVER_UPSTREAM: `http://127.0.0.1:${MOCK_PORT}/v1`,
      FAILOVER_KEY_1: KEY_A,
      FAILOVER_KEY_2: KEY_B,
      FAILOVER_LOG: path.join(TMP, 'proxy.log'),
    },
    stdio: 'ignore',
  });

  try {
    await waitFor(PROXY_PORT);
    const result = await request(PROXY_PORT, '/v1/chat/completions', {
      'content-type': 'application/json',
      authorization: 'Bearer placeholder',
    });

    const pass = result.status === 200 && result.body.includes('"used":"B"');
    console.log(`status=${result.status} body=${result.body}`);
    console.log(pass ? 'PASS: failover from A (429) to B succeeded' : 'FAIL: failover did not succeed');
    console.log(`proxy log:\n${fs.readFileSync(path.join(TMP, 'proxy.log'), 'utf8')}`);
    process.exitCode = pass ? 0 : 1;
  } catch (error) {
    console.error('FAIL:', error.message);
    process.exitCode = 1;
  } finally {
    proxy.kill('SIGTERM');
    mock.close();
    fs.rmSync(TMP, { recursive: true, force: true });
  }
});
