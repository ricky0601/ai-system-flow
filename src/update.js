// Tells users of "start" when a newer ai-system-flow is on npm. The only data
// sent is the package name in the registry URL; every failure is ignored.

import https from 'node:https';

const LATEST_URL = 'https://registry.npmjs.org/ai-system-flow/latest';
// npm's answer must be a plain release; the installed version may carry a
// prerelease or build suffix (a local checkout). No leading zeros.
const NUMBER = '(0|[1-9]\\d*)';
const RELEASE = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}$`);
const INSTALLED = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}(-[0-9A-Za-z.-]+)?(\\+[0-9A-Za-z.-]+)?$`);
const MAX_VERSION_LENGTH = 64;
// The answer is about 2 KB; anything far larger is not read to the end.
const MAX_BYTES = 1024 * 1024;

function parse(pattern, version) {
  if (version.length > MAX_VERSION_LENGTH) return null;
  const match = pattern.exec(version);
  if (!match) return null;
  const numbers = match.slice(1, 4).map(Number);
  return numbers.every(Number.isSafeInteger) ? { numbers, prerelease: Boolean(match[4]) } : null;
}

function isNewer(latest, current) {
  const a = parse(RELEASE, latest);
  const b = parse(INSTALLED, current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] > b.numbers[i];
  }
  // A release is newer than a prerelease of the same version.
  return b.prerelease;
}

/**
 * The newer version on npm, or null. No request is made when
 * NO_UPDATE_NOTIFIER or CI is set, even to an empty value, or stdout is not a
 * terminal. Redirects are not followed: the registry URL is the only request.
 *
 * node:https rather than fetch: the socket is destroyed when the check ends,
 * so a stalled connection cannot keep the process alive after the time limit,
 * and a request-own agent (agent: false) never uses a proxy, even when Node is
 * told to read proxy variables (NODE_USE_ENV_PROXY). `request` and `url` are
 * replaced in tests.
 *
 * The time limit settles the check, not the name lookup: Node's dns.lookup
 * (getaddrinfo) cannot be cancelled, so a resolver that never answers can
 * delay the exit of a run that already ended until the lookup gives up.
 * Accepted in #23 rather than a cancellable resolver (which ignores the
 * system's hosts file and scoped DNS) or a separate process for the check.
 */
export async function checkForUpdate({ current, env = process.env, isTTY = process.stdout.isTTY, request = https.request, url = LATEST_URL, timeoutMs = 1500 }) {
  if (env.NO_UPDATE_NOTIFIER !== undefined || env.CI !== undefined || !isTTY) return null;
  return new Promise((resolve) => {
    let req = null;
    // A plain timer keeps the process alive until the check settles, so a run
    // that ends early still gets the notice.
    const timer = setTimeout(() => finish(null), timeoutMs);
    function finish(version) {
      clearTimeout(timer);
      // Ends the connection in every state: connecting, waiting, or reading.
      req?.destroy();
      resolve(version);
    }
    try {
      req = request(url, { agent: false, headers: { accept: 'application/json' } }, (res) => {
        if (res.statusCode !== 200) return finish(null);
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_BYTES) return finish(null);
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            const { version } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish(typeof version === 'string' && isNewer(version, current) ? version : null);
          } catch {
            finish(null);
          }
        });
        res.on('error', () => finish(null));
      });
      req.on('error', () => finish(null));
      req.end();
    } catch {
      finish(null);
    }
  });
}

export function updateNotice(latest, current) {
  return `A newer ai-system-flow is available: ${latest} (you have ${current}). Run "npm install -g ai-system-flow@latest", or use "npx ai-system-flow@latest". Set NO_UPDATE_NOTIFIER=1 to turn this notice off.`;
}
