import { ANTIGRAVITY_SIGN_IN, createAntigravityRunner, getAntigravityLoginStatus, loginAntigravity, requireAntigravityLogin } from './antigravity.js';
import { CLAUDE_SIGN_IN, createClaudeRunner, getClaudeLoginStatus, loginClaude, requireClaudeSubscription } from './claude.js';
import { CODEX_SIGN_IN, createCodexRunner, getCodexLoginStatus, loginCodex, requireChatGptLogin } from './codex.js';

export const DEFAULT_AGENT = 'codex';

function loginStatus(getStatus, { label, method, account, signIn }) {
  return async () => {
    const status = await getStatus();
    if (!status.loggedIn) {
      return { ready: false, message: `${label}: not logged in. ${signIn}` };
    }
    if (status.method !== method) {
      return { ready: false, message: `${label}: logged in, but not with ${account}. ${signIn}` };
    }
    return { ready: true, message: `${label}: logged in with ${account}.` };
  };
}

export const AGENTS = Object.freeze({
  codex: Object.freeze({
    label: 'Codex',
    supportsDeviceAuth: true,
    login: loginCodex,
    requireLogin: requireChatGptLogin,
    createRunner: createCodexRunner,
    dataNotice: 'Sending the file contents to Codex with your ChatGPT account. Codex processes them in the cloud.',
    getLoginStatus: loginStatus(getCodexLoginStatus, { label: 'Codex', method: 'chatgpt', account: 'ChatGPT', signIn: CODEX_SIGN_IN }),
  }),
  claude: Object.freeze({
    label: 'Claude Code',
    // Used when "model" is null. Sonnet is included in every Claude plan; the
    // account's own default can be a model that needs usage credits.
    defaultModel: 'sonnet',
    supportsDeviceAuth: false,
    login: loginClaude,
    requireLogin: requireClaudeSubscription,
    createRunner: createClaudeRunner,
    dataNotice: 'Sending the file contents to Claude Code with your Claude subscription. Anthropic processes them in the cloud.',
    getLoginStatus: loginStatus(getClaudeLoginStatus, { label: 'Claude Code', method: 'subscription', account: 'a Claude subscription', signIn: CLAUDE_SIGN_IN }),
  }),
  antigravity: Object.freeze({
    label: 'Antigravity CLI',
    supportsDeviceAuth: false,
    login: loginAntigravity,
    requireLogin: requireAntigravityLogin,
    createRunner: createAntigravityRunner,
    dataNotice: 'Sending the file contents to Antigravity CLI with your Google account. Google processes them in the cloud.',
    getLoginStatus: loginStatus(getAntigravityLoginStatus, { label: 'Antigravity CLI', method: 'google', account: 'a Google account', signIn: ANTIGRAVITY_SIGN_IN }),
  }),
});

export const SUPPORTED_AGENTS = Object.freeze(Object.keys(AGENTS));
