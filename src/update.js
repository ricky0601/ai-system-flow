// Tells users of "start" when a newer ai-system-flow is on npm. The only data
// sent is the package name in the registry URL; every failure is ignored.

const LATEST_URL = 'https://registry.npmjs.org/ai-system-flow/latest';
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

function isNewer(latest, current) {
  const a = VERSION.exec(latest);
  const b = VERSION.exec(current);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i += 1) {
    if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i]);
  }
  return false;
}

/**
 * The newer version on npm, or null. No request is made when
 * NO_UPDATE_NOTIFIER or CI is set or stdout is not a terminal.
 */
export async function checkForUpdate({ current, env = process.env, isTTY = process.stdout.isTTY, fetch = globalThis.fetch, timeoutMs = 1500 }) {
  if (env.NO_UPDATE_NOTIFIER || env.CI || !isTTY) return null;
  // A plain timer, unlike AbortSignal.timeout, keeps the process alive until
  // the check settles, so a run that ends early still gets the notice.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(LATEST_URL, { signal: controller.signal, headers: { accept: 'application/json' } });
    if (!response.ok) return null;
    const { version } = await response.json();
    return typeof version === 'string' && isNewer(version, current) ? version : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function updateNotice(latest, current) {
  return `A newer ai-system-flow is available: ${latest} (you have ${current}). Run "npm install -g ai-system-flow@latest", or use "npx ai-system-flow@latest". Set NO_UPDATE_NOTIFIER=1 to turn this notice off.`;
}
