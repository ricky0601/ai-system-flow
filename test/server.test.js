import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';
import { startServer } from '../src/server.js';

function request(port, pathname, { host = `127.0.0.1:${port}`, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { Host: host } }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('serves the web view and analysis only to local hosts', async () => {
  const server = await startServer({ analysis: { version: 1, flows: [] }, port: 0 });
  after(() => server.close());
  const port = Number(new URL(server.url).port);
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:/);

  const page = await request(port, '/');
  assert.equal(page.status, 200);
  assert.match(page.body, /<script type="module" src="\/app.js">/);
  assert.match(page.headers['content-security-policy'], /script-src 'self'/);

  const i18n = await request(port, '/i18n.js');
  assert.equal(i18n.status, 200);
  assert.match(i18n.headers['content-type'], /javascript/);

  const api = await request(port, '/api/analysis', { host: `localhost:${port}` });
  assert.deepEqual(JSON.parse(api.body), { version: 1, flows: [] });

  assert.equal((await request(port, '/api/analysis', { host: `evil.example:${port}` })).status, 403);
  assert.equal((await request(port, '/../package.json')).status, 404);
  assert.equal((await request(port, '/api/analysis', { method: 'POST' })).status, 405);
});
