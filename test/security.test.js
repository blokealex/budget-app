import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { hostAllowed } from '../src/security.js';

const PORT = 3900 + Math.floor(Math.random() * 90);
let server;

before(async () => {
  server = spawn(process.execPath, ['--no-warnings', 'src/server.js'], {
    env: { ...process.env, PORT: String(PORT), BUDGET_DB: ':memory:' }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((ok, fail) => {
    server.stdout.on('data', d => String(d).includes('running') && ok());
    server.on('exit', code => fail(new Error('server exited ' + code)));
  });
});
after(() => server.kill());

// Raw request so we can set Host and Origin the way an attacker's page would.
function call(method, path, headers = {}, body) {
  return new Promise((ok, fail) => {
    const req = request({ host: '127.0.0.1', port: PORT, method, path, headers: { host: `localhost:${PORT}`, ...headers } }, res => {
      let data = ''; res.on('data', c => data += c); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', fail);
    if (body) req.write(body);
    req.end();
  });
}

test('the app itself works, with security headers', async () => {
  const page = await call('GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  const ok = await call('POST', '/api/not-duplicates', { 'x-budget-app': '1', origin: `http://localhost:${PORT}`, 'content-type': 'application/json' },
    JSON.stringify({ date: '2026-01-01', amount: -100 }));
  assert.equal(ok.status, 200);
});

test('DNS rebinding: requests addressed to another host name are refused', async () => {
  const r = await call('GET', '/api/report', { host: `evil.example.com:${PORT}` });
  assert.equal(r.status, 403);
});

test('cross-site changes are refused', async () => {
  // A form or fetch from another site can't add the custom header...
  const noHeader = await call('POST', '/api/delete', { 'content-type': 'text/plain' }, JSON.stringify({ id: 1 }));
  assert.equal(noHeader.status, 403);
  // ...and if it somehow did, its Origin gives it away.
  const wrongOrigin = await call('POST', '/api/delete', { 'x-budget-app': '1', origin: 'https://evil.example.com' }, JSON.stringify({ id: 1 }));
  assert.equal(wrongOrigin.status, 403);
});

test('allowed host names', () => {
  for (const h of ['localhost:3000', '127.0.0.1:3000', '[::1]:3000', 'mac-mini.tail1234.ts.net']) assert.ok(hostAllowed(h), h);
  for (const h of ['evil.example.com', 'localhost.evil.com', 'ts.net.evil.com', '']) assert.ok(!hostAllowed(h), h);
});
