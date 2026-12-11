# AGENTS.md

Rules for anyone, human or AI agent, changing this repository. `README.md` is for users of the
tool; this file is for contributors.

ai-system-flow is an npm CLI that reads a local project folder, asks the user's own agent CLI
(Codex, signed in with ChatGPT) to map its architecture and workflows, and serves the result as a
local web view. Published as `ai-system-flow` on npm under Apache-2.0.

## Commands

```sh
npm test                                   # node:test, all files under test/
node bin/ai-system-flow.js --help          # run the CLI from the checkout
npm pack --dry-run                         # what would be published
```

There is no build step and no lint step. A change is done when `npm test` passes and the changed
behaviour has been checked directly (CLI run, or the web view in a browser for UI changes).

## Layout

| Path | Responsibility |
|---|---|
| `bin/ai-system-flow.js` | Entry point; calls `main` in `src/cli.js`. |
| `src/cli.js` | Commands (`init`, `agent status`, `agent login`, `start`), help text, saving `.ai-system-flow/analysis.json`. |
| `src/config.js` | `ai-system-flow.config.json` defaults and validation, default excludes, supported agents and languages. |
| `src/scan.js`, `src/gitignore.js` | Reading the project folder: include/exclude, `.gitignore`, secret skipping and redaction, generated/minified detection. |
| `src/batches.js` | Splits files into agent batches with hash-anchored boundaries (stable under small edits). |
| `src/prompts.js`, `src/schemas.js` | Extraction and synthesis prompts, JSON Schemas for agent output. |
| `src/evidence.js` | Verifies every cited `file:line` quote against the text that was sent. |
| `src/validate.js` | Checks agent output against the JSON Schema subset in `src/schemas.js`, for agents that do not enforce it. |
| `src/analyze.js` | The pipeline: batches → extraction → verified facts → synthesis → final analysis, with cache and metrics. |
| `src/cache.js` | Content-keyed file cache in `.ai-system-flow/cache`. |
| `src/agents/index.js` | Agent registry: sign-in, sign-in check, status, runner, and messages per supported agent id. |
| `src/agents/resolve.js` | Shared `PATH` lookup that never picks an agent CLI inside the analyzed project or from a relative entry. |
| `src/agents/process.js` | Shared agent process spawning: timeout, process-tree stop, attached sign-in, empty folders, Windows quoting. |
| `src/agents/codex.js` | Everything Codex-specific: arguments, sign-in and its check, command resolution, event inspection. |
| `src/agents/claude.js` | Everything Claude Code-specific: isolation flags, sign-in and its check, command resolution, event inspection. |
| `src/agents/antigravity.js` | Everything Antigravity CLI (`agy`)-specific: session settings, sign-in and its check, command resolution, event inspection. |
| `src/update.js` | The new-version notice for `start`: one npm registry request, opt-out with `NO_UPDATE_NOTIFIER`. |
| `src/server.js` | Local HTTP server for `web/` and `/api/analysis`. |
| `web/` | The viewer: plain ES modules and CSS, no framework. `i18n.js` holds every UI string. |
| `test/` | Unit and integration tests (`node:test`). `helpers.js` creates temp project trees. |
| `ci/` | Windows smoke test, the fake Codex, Claude Code, and agy CLIs it drives, and the agy transcript recorder. Not published. |
| `docs/troubleshooting/` | One file per CI or development problem, in a fixed format; see its `README.md`. Not published. |

## Invariants

Do not weaken these without an explicit decision recorded in the commit message.

- **Reading**: only regular files under the configured include paths. Never run Git, never read
  `.git`, never follow symlinks, never leave the project folder. `.gitignore` is read as plain text.
- **Secrets**: likely secret files are skipped and token formats redacted before anything is sent.
  New skip or redaction rules need a test in `test/scan.test.js`.
- **Agent authentication** stays with the agent's official CLI. ai-system-flow never stores or
  reads credentials. For Codex, ChatGPT login is required; for Claude Code, a Claude subscription
  login; for the Antigravity CLI, a Google account login. API-key and provider variables are
  stripped from the environment so runs never bill an API key.
- **Agent executable**: each command resolves the agent CLI once with `resolveOnPath` in
  `src/agents/resolve.js` and passes that result to the sign-in check, `agent login`, and every
  analysis run. Candidates inside the analyzed project (by path or link target), in the
  `node_modules/.bin` of the project or a folder above it (what npx adds), and in relative `PATH`
  entries are never run, and the agent's own `PATH` is limited to the checked entries.
- **Agent sandbox**: every agent runs in an empty temporary folder; the prompt is its only view of
  the project, sent on stdin.
  - Codex runs in a read-only sandbox with its tools disabled. Any tool-call event aborts the run
    (`ALLOWED_ITEM_TYPES` in `src/agents/codex.js`).
  - Claude Code has no read-only sandbox; it runs with `--safe-mode` and no tools except the
    structured-output one. A session that starts with any other tool, MCP server, skill, command,
    non-built-in plugin, hook, or an API key is aborted, and so is any event the checks cannot
    inspect (`inspectClaudeEvent` in `src/agents/claude.js`). Never use `--bare`: it ignores the
    subscription login.
  - The Antigravity CLI cannot remove its tools or the user's own customizations. Analysis runs
    use `SESSION_SETTINGS` (strict approval, deny rules for file, command, MCP, and URL actions,
    no API-key provider, no paid credits) and `--disable-slash-commands`; `agent status` uses
    narrower settings and `agent login` runs `agy acp --login`; neither is checked this way. An analysis run is aborted
    unless `init` reports `permission_mode: strict` and the sent schema, and on any tool or
    subagent step, unknown event, or output after the result (`inspectAntigravityEvent` in
    `src/agents/antigravity.js`); the answer is checked with `src/validate.js`. The prompt is
    already on stdin when `init` arrives, so this check decides whether the answer is used, not
    whether the files are sent. Hooks, MCP servers, and rules in the user's own `~/.gemini` are
    the user's responsibility and are documented in the README, decided in #3.
- **Evidence**: only facts whose quote exists at the cited line (±3 lines) reach synthesis. The UI
  labels connections "Cited in code" or "Inferred"; never present an inference as cited.
- **Local server**: binds to `127.0.0.1` only, rejects foreign `Host` headers, and sends the CSP in
  `src/server.js`. No external requests from the viewer (no CDNs, no web fonts from the network).
- **Network**: apart from the agent CLIs, the only request is `start`'s version check to
  `https://registry.npmjs.org/ai-system-flow/latest` (package name only; skipped with
  `NO_UPDATE_NOTIFIER`, `CI`, or no terminal; errors ignored; decided in #9). Tests never reach the
  real registry.
- **Dependencies**: none at runtime. Node.js 20+ and ESM only. Adding a dependency is a design
  decision, not a convenience.
- **Packaging**: `package.json` `files` limits what is published. Check `npm pack --dry-run` when
  adding top-level files.

## Analysis pipeline

- Cache keys are hashes of the agent id, model, prompt text, and schema. Any wording change in `src/prompts.js`
  invalidates every user's cache and the next run re-analyzes everything; mention it in the commit.
- Continuity hints from the previous analysis are excluded from cache keys on purpose.
- Only the synthesis prompt depends on `language`; extraction stays language-neutral so a language
  switch costs one agent call.
- Changing the shape of `analysis.json` requires bumping `ANALYSIS_VERSION` in `src/analyze.js`
  (`start --reuse` refuses other versions).
- Prompts and schemas are agent-neutral. Agent-specific behaviour belongs in `src/agents/<name>.js`.
- Measure real runs at least twice before claiming a speed or token improvement; run-to-run
  variance is about 12%.

## Web view

- Every user-visible string goes through `web/i18n.js` and must exist in both `en` and `ko`.
  Agent-written text arrives already translated; do not translate it in the UI.
- A new file under `web/` must be added to `ASSETS` in `src/server.js` and to `test/server.test.js`.
- Design direction (top of `web/app.css`): drafting vellum, graphite surfaces, one ink-blue accent,
  the `§` citation mark. Use the existing CSS custom properties; support light and dark.
- Korean (`:lang(ko)`): a Hangul font stack, body line-height about 1.6, headings at weight 600,
  no italics, `word-break: keep-all`. Mono fonts have no Hangul: meta text that can carry
  translated words uses the interface font.
- Layout breakpoints are 1080, 800 and 480 px. Check UI changes at 1440×900 and 390×844, in light
  and dark, in both languages, with no horizontal overflow and no console errors.
- Map selection lives in the URL (`#map/node/<id>`, `#map/link/<n>`); keep back/forward working.

## Cross-platform

macOS, Linux and Windows are supported. CI runs the tests on Linux and Windows with Node 20 and
22; macOS is out of CI while GitHub-hosted macOS runners are unreliable, so run `npm test` on a
Mac for changes that could behave differently there, and add `macos-latest` back to
`.github/workflows/test.yml` once the runners are stable.

- Relative project paths are always `/`-joined strings; use `path` only for real filesystem paths.
- Convert module URLs with `fileURLToPath`, never `URL.pathname`.
- Do not rely on shell globbing or `shell: true`. Start agent CLIs through a resolver like
  `resolveCodexCommand`; on Windows npm shims are `.cmd` files that `spawn` cannot run directly.
- Stopping a run must end the whole process tree and wait for exit before cleanup (Windows keeps
  the working folder locked).
- Changes to process spawning should go through a pull request so the Windows CI jobs run,
  including `ci/windows-smoke.mjs`. A draft runs only `test (windows-latest, 20)` and
  `release-toolchain`; the smoke test and the other platforms run once it is ready for review.

## Tests

- Every behaviour change comes with a test. Agents are tested with fake CLIs or injected runners,
  never with a real login in CI.
- Tests must pass on Windows: no POSIX-only paths, no reliance on file modes or symlink support
  without a guard.
- `test/fixtures/agy-transcript.json` is a recorded real agy run made with the current
  `SESSION_SETTINGS` and extraction schema. Its test fails once either changes. Re-record it
  locally with a signed-in agy: `node ci/record-agy-transcript.mjs [path to agy]` (one model call,
  synthetic project file). After verifying a new agy version, widen the tested range in
  `untestedAntigravityVersion` and `TESTED_VERSIONS` in `src/agents/antigravity.js`.

## Git and releases

- Conventional commit messages in English (`feat(scope):`, `fix:`, `chore:`, `ci:`), one concern
  per commit, body explaining why. No `Co-authored-by` trailers.
- Stage files explicitly; never `git add .`.
- Open pull requests as drafts while they are being worked on and reviewed; mark them ready for
  review when done, and merge only after the run that starts then has passed. A draft runs two CI
  jobs, a ready pull request all of them, and a new push cancels the run for the previous head
  (`.github/workflows/test.yml`, decided in #24). Re-running a draft run keeps its two jobs; a
  full run needs a new event (push, reopen, or ready for review) while the PR is not a draft.
  Converting a ready PR back to a draft starts no run; its last full run stays until the next push.
- Release: `npm version patch|minor` then `git push --follow-tags`. The `publish` workflow
  (`.github/workflows/publish.yaml`) checks that the tag matches `package.json`, runs the tests,
  and publishes with npm trusted publishing and provenance. Do not run `npm publish` locally.
- Every npm version has a GitHub release with the same tag. The `publish` workflow creates a
  draft with generated notes before `npm publish` and makes it public, marked latest, once
  publishing succeeds. If a run fails part-way, re-run it: an existing release is kept, a version
  already on npm is not published again, and a public release is left untouched. Prereleases and
  versions lower than npm's `latest` are refused. Edit the notes afterwards for user-facing
  highlights and upgrade notes.
- Workflow actions are pinned to full commit SHAs with the version as a comment, and updated only
  through Dependabot pull requests (`.github/dependabot.yml`). The exact Node version in `publish`
  (and the npm it bundles) is pinned too; bump it by hand. Never use a tag or a version range in a job that can
  publish. The `release-toolchain` job in `test.yml` runs the publish job's actions and Node on
  every pull request, so a toolchain change is tested before a release tag; change both together
  (`test/workflows.test.js` fails otherwise).
- These pins fix which action code and Node version run, not the bytes `setup-node` downloads or
  the runner image, and any `v*` tag push still starts a release. Both gaps are tracked in #20.
- User-visible changes update `README.md` in the same change.
