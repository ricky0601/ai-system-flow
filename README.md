# ai-system-flow

Visualize local project architecture and workflows with your own AI agent.

ai-system-flow reads a local project folder, asks **your** agent to map its architecture and system workflows, and shows the result in a local web view. Every connection links to the source lines the agent cited.

## Quick start

Run these in the project folder you want to analyze:

```sh
npx ai-system-flow init          # creates ai-system-flow.config.json
npx ai-system-flow agent status  # checks that the configured agent is signed in (Codex by default)
npx ai-system-flow start         # analyzes the project and opens http://127.0.0.1:4317
```

To use Claude Code instead of Codex, set `"agent": "claude"` in `ai-system-flow.config.json`; for the Antigravity CLI, set `"agent": "antigravity"`.

The agent must be signed in before `start`. `agent status` and `start` check the sign-in and say how to sign in when it is missing or, for Codex and Claude Code, uses the wrong account. The Antigravity check cannot tell a personal Google account from a Google Cloud project sign-in.

If it is not signed in, you can run `npx ai-system-flow agent login` (optional): it starts the agent's own sign-in command below in an empty folder outside the project, without the API-key and provider variables that analysis runs also remove, and checks the result. When the agent is already signed in with the required account, it says so and starts nothing. ai-system-flow never sees or stores your credentials.

| Agent | `agent login` runs | Sign in with |
|---|---|---|
| Codex (default) | `codex login` (`codex login --device-auth` with `agent login --device-auth`, for remote or headless machines) | your ChatGPT account |
| Claude Code | `claude auth login --claudeai` | your Claude subscription |
| Antigravity CLI | `agy acp --login`: open the printed link and paste the code back | a personal Google account, not a Google Cloud project (the check confirms quota access, not the account type, so a Cloud project sign-in is not detected and may bill that project) |

You can also run these commands yourself. Run them from a folder outside the project, so the project's own agent configuration is not loaded, and for agy in a shell where none of `GEMINI_API_KEY`, `AGY_ADC_AUTH`, `GOOGLE_*`, and `AGY_LLM_GATEWAY_*` is set. On Windows, `agent login` does not start Codex through a `codex.cmd` wrapper other than the one npm installs, since that needs a shell; run `codex login` yourself in that case.

Or install the command once with `npm install -g ai-system-flow` and drop the `npx`; do this for a project you do not trust (see [What is read and sent](#what-is-read-and-sent)). Installing it as a project dependency is not needed: it adds nothing to your `package.json`.

Add `.ai-system-flow/` to your `.gitignore`. It holds the saved analysis and the agent cache.

## Commands

| Command | What it does |
|---|---|
| `init` | Creates `ai-system-flow.config.json` in the current folder. |
| `agent status` | Shows whether the agent set in the config (Codex when there is no config yet) is signed in with the required account, and how to sign in if not. |
| `agent login` | Optional. Starts the agent's own sign-in when it is not signed in with the required account. |
| `agent login --device-auth` | Signs Codex in with a device code, for remote or headless machines. |
| `start` | Analyzes the project and opens the web view. |
| `start --reuse` | Shows the last saved analysis without calling the agent. |
| `start --fresh` | Re-analyzes every file instead of reusing cached results. |
| `start --no-open` | Does not open the browser. |

## Time and usage

Analysis runs on your own subscription (ChatGPT through Codex, Claude through Claude Code, or your Google account's Antigravity plan through the Antigravity CLI), so it counts toward that plan's usage. The free Antigravity quota is small: a few runs can use a noticeable part of the weekly limit, so a paid Google AI plan is recommended for larger projects. Switching agents analyzes everything again: cached results are kept per agent. The first run after upgrading from a version without Claude Code support also analyzes everything again, because cached results are now stored per agent and model. As a reference point, with Codex, a 206-file React project (1.3 MB of text):

| Run | Time | Agent calls | Input tokens |
|---|---|---|---|
| First analysis | about 5 minutes | 12 | about 570,000 |
| After changing `language` | about 2 minutes | 1 | about 26,000 |

Later runs re-send only the batches whose files changed, plus one synthesis call. Use `include` and `exclude` to keep large folders out.

## Configuration

`ai-system-flow.config.json`:

| Option | Default | Meaning |
|---|---|---|
| `agent` | `"codex"` | Agent used for analysis: `"codex"` (Codex CLI), `"claude"` (Claude Code), or `"antigravity"` (Antigravity CLI, `agy`). |
| `model` | `null` | Claude Code only: the model alias or full name, such as `"sonnet"`, `"opus"`, or `"claude-sonnet-5"`. `null` uses `"sonnet"`, which every Claude plan includes; your Claude Code default model and settings are not used. A model your plan does not include stops with a message, or uses your usage credits if you turned them on. Changing it analyzes everything again. Must stay `null` for Codex and the Antigravity CLI, which uses your account's default model. |
| `language` | `"en"` | Language of the web view and of the agent's descriptions: `"en"` or `"ko"` (`"KR"`, `"ko-KR"`, `"US"` are accepted too). Changing it re-runs only the final synthesis step when the extracted facts are cached; code, paths, and ids stay as written. |
| `include` | `["."]` | Folders or files to read, relative to the project folder. |
| `exclude` | dependencies, build output, lockfiles, tests, `docs`, licenses, changelogs, SVGs | Names or globs without `/` (`dist`, `*.test.*`) match a file or folder at any depth. Entries with `/` (`docs/generated`) match that path from the project root. |
| `respectGitignore` | `true` | Also skip what the project's `.gitignore` files ignore. |
| `limits.maxFileBytes` | `100000` | Files larger than this are skipped. |
| `limits.maxTotalBytes` | `3000000` | Reading stops once this much text has been collected. |
| `port` | `4317` | Local web view port. |

## What is read and sent

- Only regular text files under `include` are read. ai-system-flow never runs Git, never reads `.git`, never follows symlinks, and never leaves the project folder. `.gitignore` files are read as plain text.
- Likely secret files (`.env`, `*.pem`, `*.key`, `.npmrc`, ...) are skipped, and common token formats are redacted before sending.
- `start` asks the npm registry (`https://registry.npmjs.org/ai-system-flow/latest`) whether a newer ai-system-flow exists, while it works, and prints one line at the end if there is one. Only the package name is sent, no project data; nothing is cached or written. It waits at most 1.5 seconds, then closes the connection, follows no redirects, and ignores any failure. One exception: the operating system's name lookup for the registry cannot be stopped, so when DNS does not answer and `start` has already ended with an error, the command can return only once the lookup gives up. Proxy variables such as `HTTPS_PROXY` are not used, even when Node is set to read them (`NODE_USE_ENV_PROXY`), so on a network that requires a proxy the check simply fails. No request is made when `NO_UPDATE_NOTIFIER` or `CI` is set or the output is not a terminal; set `NO_UPDATE_NOTIFIER=1` to turn it off.
- The web view's **Coverage** tab lists every analyzed file and every skipped path with the reason.
- The agent CLI is looked up once per command on `PATH`, and that same executable is used for the sign-in check, `agent login`, and every analysis run. An executable inside the analyzed project is never run, even when `npx` puts the project's `node_modules/.bin` first on `PATH` or a link points into the project. Neither is one in the `node_modules/.bin` of a folder above the project, which `npx` also adds: when you analyze one package of an npm workspace, the workspace root's `node_modules/.bin` holds executables from every package's dependencies. An executable that links into such a folder's `node_modules` is not run either. Other `node_modules/.bin` folders on `PATH`, such as the ones version managers like mise install agent CLIs into, are used as usual. Relative `PATH` entries are ignored, and skipped entries are not passed on to the agent. If the agent is found only inside the project or in such a `node_modules/.bin` above it, ai-system-flow stops and names the file: install the agent CLI outside the project, for example globally. This keeps a project or one of its dependencies from replacing the agent; it does not check that an executable elsewhere on `PATH` is the official CLI. It also covers only the programs ai-system-flow starts itself: `npx` starts ai-system-flow with the `node` found first on its `PATH`, where the project's `node_modules/.bin` comes first. In a project you do not trust, for example one with a committed `node_modules` folder, install ai-system-flow globally and run `ai-system-flow` instead of `npx ai-system-flow`. The browser is opened with `/usr/bin/open` on macOS, `cmd.exe` from the Windows system folder on Windows, and an `xdg-open` outside the project on Linux (none is started if the only one is inside the project); stopping a run on Windows uses the system `taskkill.exe`.
- File contents are sent to the configured agent: Codex processes them in OpenAI's cloud under your ChatGPT account, Claude Code in Anthropic's cloud under your Claude subscription, the Antigravity CLI in Google's cloud under your Google account. ai-system-flow has no server of its own and stores no credentials; authentication is handled by the official agent CLI. API-key variables are removed from the agent's environment, and for Codex and Claude Code an API-key or cloud-provider login is refused, so runs never bill an API key. The Antigravity CLI ignores a Gemini API-key setup, but a Google Cloud project sign-in is not detected (see below). The web view is served only on `127.0.0.1`.
- Codex runs with shell, web search, plugins, and user config disabled, in an empty read-only working folder. The run is aborted if the model attempts any tool call.
- Claude Code runs in safe mode in an empty working folder, with every tool, hook, MCP server, skill, `CLAUDE.md` file, and your user and project settings turned off, and no plugins except the ones built into Claude Code; its only tool returns the structured answer. There is no separate read-only file sandbox: with no tools, the model cannot touch files. The run is aborted if the session starts with anything more, uses an API key, runs a hook, prints output that cannot be checked, or the model attempts any other tool call.
- The Antigravity CLI cannot turn off its tools or your own customizations. Every launch by ai-system-flow, including `agent status` and `agent login`, runs in an empty working folder. Analysis runs get session-only settings: deny every file, command, MCP, and URL action; strict approval, which a non-interactive run cannot grant; ignore a Gemini API-key setup; never spend paid AI credits. Gemini API-key, Application Default Credentials, Google Cloud, and gateway variables are removed. Of these settings, only strict approval is checked at run time: the run is aborted unless the session reports it and the expected answer format. The file contents are passed to agy before it reports its session, so this check decides whether the answer is used, not whether the contents are sent. It is also aborted if the model starts any tool or subagent step, or if agy prints output that cannot be checked. The answer is then checked against the expected format. Limits:
  - Web search, subagents, and scheduling are not covered by any setting. They are stopped only once their step starts, so a web search, subagent work, or a schedule may already have happened. With agy 1.5.27, a recurring schedule requested in a stopped run was saved in that run's conversation but did not run after the run was stopped; resuming that conversation in agy (for example with `agy --continue`) was not tested.
  - Hooks, MCP servers, and rules (`GEMINI.md`, `AGENTS.md`) that you set up in your own `~/.gemini` still load and run as in any `agy` session. Hooks receive the conversation, which includes the file contents.
  - ai-system-flow does not know which model agy uses. After changing the model in agy, run `start --fresh` so cached answers from the previous model are not reused.
  - Each run is saved as a conversation in `~/.gemini/antigravity-cli`.
  - Sign in with a personal Google account: a Google Cloud project sign-in (pay as you go) is not detected and may bill that project; this was not tested with a Cloud project. Sign-in is checked with the dedicated `agy usage --json` command, not a model prompt. The check ignores a saved Gemini API-key provider and disables paid AI credits. If the check cannot complete, analysis stops without treating the failure as a sign-out.

## How analysis works

On macOS and Linux, timing out or interrupting a non-interactive agent run stops its local process group before cleanup. Suspending ai-system-flow with Ctrl+Z suspends the running agents too and `fg` continues them; time spent suspended does not count against the time limit. Use `fg` rather than `bg` when the terminal has `stty tostop` set: a background write then stops ai-system-flow alone.

1. Files are split into batches with line numbers.
2. For each batch, the agent extracts components, relations, and entrypoints, each with a cited `file:line` and an exact quote.
3. ai-system-flow checks each citation against the file it sent. Facts whose quote does not exist at the cited line are discarded.
4. The agent synthesizes the architecture and the main workflows from the remaining facts only.
5. Connections and steps backed by a checked citation are shown as **Cited in code**; the rest as **Inferred**. A citation proves that the quoted line exists, not that the agent's interpretation of it is correct, so review the result like any other generated documentation.

## Requirements

- Node.js 20 or later
- One agent CLI:
  - [Codex CLI](https://github.com/openai/codex) (`npm install -g @openai/codex`) signed in with ChatGPT, or
  - [Claude Code](https://code.claude.com) signed in with a Claude subscription (Pro, Max, Team, or Enterprise). Tested with 2.1.322; a version without `--safe-mode` stops with an error instead of running unisolated, or
  - [Antigravity CLI](https://antigravity.google/docs/getting-started) (`agy`) signed in with a personal Google account. Tested with 1.5.27; `start` warns about a version outside 1.5.27 or later 1.5.x but still runs, and the run-time checks stop a session that no longer starts locked. Its installer adds its folder to `PATH` in your shell profile. On Windows, use a drive-qualified or UNC `PATH` entry containing the native `agy.exe`.
- macOS, Linux, or Windows. Tests run in CI on Linux and Windows, including how each agent is started on Windows, and locally on macOS; full analyses have been run on macOS with Codex and with Claude Code.

## Contributing

Issues and pull requests are welcome. If you build on ai-system-flow or change it in your own copy, I would be glad to hear about it in an issue or pull request. This is a request, not a license condition.

```sh
npm test
```

## License

Licensed under the [Apache License 2.0](LICENSE). Redistributions must keep the [NOTICE](NOTICE) file and mark modified files as changed.
