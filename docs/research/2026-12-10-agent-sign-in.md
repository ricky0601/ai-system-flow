# How other tools handle sign-in for agent CLIs they run (2026-12-10)

Context: #12 removed `agent login` (#14); the post-merge review found that the manual agy sign-in
lost the empty folder and the cleaned environment, and the PowerShell form broke on 7.3+ (#15).
Question: how do the leading tools handle sign-in for third-party agent CLIs?

Method: four parallel research lanes over primary sources (source code via `gh api`, official
docs). No agent CLI was run and no credentials were used. "Unconfirmed" means no primary source.

## Key finding: agy has a sign-in-only command

`agy acp --login`, documented on the Antigravity ACP page
(https://antigravity.google/docs/ide/extensions/acp/, verified directly):

> `--login` — Sign in with Google interactively in the terminal by pasting a code, then exit.
> Works over SSH.

The same page: "Sign in once with an interactive agy session, or run `agy acp --login`. `agy acp`
reuses the cached credentials." No TUI and no `/exit` are involved.

Used by T3 Code (`pingdotgg/t3code`, `apps/server/src/provider/Drivers/AntigravityDriver.ts`
L865-880, verified directly): spawns `agy acp --login` with a chosen `cwd`, a filtered env
(`extendEnv: false`, DISPLAY removed), not through a shell. Paradev suggests the same command on
auth failure (`packages/host-service/src/chat-v3/agentLogin.ts`).

Open questions, need a real agy run:
- Does `agy acp --login` accept `--settings` (issue google-antigravity/antigravity-cli#1929
  reports `agy acp` rejected it on 1.5.18)? Without it, does a saved `modelProvider: "gemini"`
  with `GEMINI_API_KEY` removed stop the sign-in?
- Is the cached login it writes the same one `agy usage --json` and print mode use?
- Does it distinguish personal from Workspace/Cloud accounts? (ACP advertises `oauth-personal`
  and `oauth-business`; `--login` wording only says "Sign in with Google".)
- Windows behaviour.

## How others do it

| Tool | Sign-in | Account-type check | API-key billing | Login isolation |
|---|---|---|---|---|
| ACP spec (agentclientprotocol.com) | `authenticate` (agent-driven) or `terminal` method: client runs the agent's login interactively | `auth/status` is display only | No guarantee | None |
| Zed | Embedded terminal task or ACP `authenticate`; recognizes success text for Gemini and remote Claude | Agent-reported status | Can inject its own keys | No dedicated cwd |
| Claude Agent ACP | Terminal: `claude auth login --claudeai` (or `--console` for API billing) | `claude auth status --json`, API keys and `apiKeyHelper` ranked over subscription | Allows keys | Unconfirmed |
| Codex ACP | Codex app-server managed browser or device-code login | `account/read`, `account.type === "chatgpt"` | Also accepts `CODEX_API_KEY`, `OPENAI_API_KEY` | Unconfirmed |
| Paradev (formerly Superset) | Embedded native login terminal, polls for a subscription | Credential fingerprints | Strips two ambient Anthropic vars | Falls back to HOME |
| T3 Code | `agy acp --login` in a temp cwd, filtered env | Access and model check, not tier | Injects keys only for selected modes | Temp cwd; imports global skills/MCP |
| Vibe Kanban | Docs delegate to the user; optional Codex `login` script | File timestamps | Optional `ANTHROPIC_API_KEY` removal, warns on API-key source | No |
| Claude Squad, Opcode, Crystal | Delegate to user / tmux | None confirmed | Claude Squad recommends `OPENAI_API_KEY` | Runs in worktree |
| Sculptor | Drives Pi's `/login` in an embedded PTY, polls credential files | Presence, not validity | Not confirmed | HOME, inherited env |
| Conductor | Uses existing CLI auth; settings warn an inherited key "may use API billing" | Shows status | Explicit key modes | Unconfirmed |
| claude-code-action | User runs `claude setup-token`, token as `CLAUDE_CODE_OAUTH_TOKEN` | Presence only | Docs: API key "always used when present" non-interactively | Loads user/project settings |
| codex-action, Codex CI | API key/OIDC; for ChatGPT, device-code login or seeded `auth.json` | `codex login status`; `forced_login_method = "chatgpt"` | `CODEX_API_KEY` can override saved auth at run time | Not sanitized |

## Takeaways

1. Nobody else drives an agent's chat TUI for sign-in except Sculptor (for Pi). The common
   patterns are: delegate to the user, or launch the CLI's own sign-in command in an attached or
   embedded terminal.
2. For agy, the documented `agy acp --login` removes the reason #12 gave for dropping
   `agent login` (TUI driving and `/exit`). Spawned directly, it also avoids shell quoting, so the
   PowerShell problem from #14 does not arise.
3. Account-type checks in the best tools use agent-reported status (`codex login status` or
   `account/read`, `claude auth status --json`), which ai-system-flow already does. No tool
   verifies a personal Google account for agy; `whoami` is an open request
   (antigravity-cli#1069).
4. None of the reviewed tools guarantees "never bill an API key" as strictly as ai-system-flow.
   Related notes worth checking: Claude `apiKeyHelper` outranks a subscription; `CODEX_API_KEY`
   overrides saved Codex auth at run time (already stripped); agy `usage` was reported to start
   configured MCP servers on 1.5.22 (antigravity-cli#2169).
5. Token handoff (`setup-token`, seeded `auth.json`) puts a credential in the wrapper's hands and
   does not fit the "never store or read credentials" invariant.
