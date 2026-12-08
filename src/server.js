import { readFile } from 'node:fs/promises';
import http from 'node:http';

const WEB_DIR = new URL('../web/', import.meta.url);
const ASSETS = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/i18n.js': ['i18n.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
};
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

/** Serves the web view and the analysis JSON on the loopback interface only. */
export async function startServer({ analysis, port, host = '127.0.0.1' }) {
  const assets = new Map();
  for (const [route, [file, type]] of Object.entries(ASSETS)) {
    assets.set(route, { type, body: await readFile(new URL(file, WEB_DIR)) });
  }
  assets.set('/api/analysis', { type: 'application/json; charset=utf-8', body: Buffer.from(JSON.stringify(analysis)) });

  const server = http.createServer((req, res) => {
    const send = (status, type, body, extra = {}) => {
      res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, ...extra });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    const actualPort = server.address().port;
    // Rejecting foreign Host headers blocks DNS-rebinding access from other sites.
    if (req.headers.host !== `127.0.0.1:${actualPort}` && req.headers.host !== `localhost:${actualPort}`) {
      return send(403, 'text/plain; charset=utf-8', 'Forbidden');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(405, 'text/plain; charset=utf-8', 'Method Not Allowed', { Allow: 'GET, HEAD' });
    }
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname === '/favicon.ico') return send(204, 'image/x-icon', '');
    const asset = assets.get(pathname);
    if (!asset) return send(404, 'text/plain; charset=utf-8', 'Not Found');
    return send(200, asset.type, asset.body);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
