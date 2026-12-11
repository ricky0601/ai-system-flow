// Tells users of "start" when a newer ai-system-flow is on npm. The only data
// sent is the package name in the registry URL; every failure is ignored.

const LATEST_URL = 'https://registry.npmjs.org/ai-system-flow/latest';
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
// The answer is about 2 KB; anything far larger is not read to the end.
const MAX_BYTES = 1024 * 1024;

function isNewer(latest, current) {
  const a = VERSION.exec(latest);
  const b = VERSION.exec(current);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i += 1) {
    if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i]);
  }
  return false;
}

async function readLimited(body) {
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.length;
    if (size > MAX_BYTES) throw new Error('response too large');
    chunks.push(value);
  }
}

/**
 * The newer version on npm, or null. No request is made when
 * NO_UPDATE_NOTIFIER or CI is set, even to an empty value, or stdout is not a
 * terminal. Redirects are not followed: the registry URL is the only request.
 */
export async function checkForUpdate({ current, env = process.env, isTTY = process.stdout.isTTY, fetch = globalThis.fetch, timeoutMs = 1500 }) {
  if (env.NO_UPDATE_NOTIFIER !== undefined || env.CI !== undefined || !isTTY) return null;
  // A plain timer, unlike AbortSignal.timeout, keeps the process alive until
  // the check settles, so a run that ends early still gets the notice.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(LATEST_URL, { signal: controller.signal, redirect: 'error', headers: { accept: 'application/json' } });
    if (!response.ok || !response.body) return null;
    const { version } = JSON.parse(await readLimited(response.body));
    return typeof version === 'string' && isNewer(version, current) ? version : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    // Also ends an error response's body that was never read.
    controller.abort();
  }
}

export function updateNotice(latest, current) {
  return `A newer ai-system-flow is available: ${latest} (you have ${current}). Run "npm install -g ai-system-flow@latest", or use "npx ai-system-flow@latest". Set NO_UPDATE_NOTIFIER=1 to turn this notice off.`;
}
