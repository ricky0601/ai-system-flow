# ai-system-flow

Visualize local project architecture and workflows with your own AI agent.

ai-system-flow reads a local project folder, asks **your** agent to map its architecture and system workflows, and shows the result in a local web view. Every connection links to the source lines the agent cited.

## Quick start

Run these in the project folder you want to analyze:

```sh
npx ai-system-flow init          # creates ai-system-flow.config.json
npx ai-system-flow agent login   # signs in to Codex with your ChatGPT account
npx ai-system-flow start         # analyzes the project and opens http://127.0.0.1:4317
```

Or install the command once with `npm install -g ai-system-flow` and drop the `npx`. Installing it as a project dependency is not needed: it adds nothing to your `package.json`.

Add `.ai-system-flow/` to your `.gitignore`. It holds the saved analysis and the agent cache.

## Commands

| Command | What it does |
|---|---|
| `init` | Creates `ai-system-flow.config.json` in the current folder. |
| `agent login` | Signs in to Codex with your ChatGPT account. Add `--device-auth` on remote or headless machines. |
| `agent status` | Shows whether Codex is signed in with ChatGPT. |
| `start` | Analyzes the project and opens the web view. |
| `start --reuse` | Shows the last saved analysis without calling the agent. |
| `start --fresh` | Re-analyzes every file instead of reusing cached results. |
| `start --no-open` | Does not open the browser. |

## Time and usage

Analysis runs on your ChatGPT account through Codex, so it counts toward your ChatGPT usage. As a reference point, a 206-file React project (1.3 MB of text):

| Run | Time | Agent calls | Input tokens |
|---|---|---|---|
| First analysis | about 5 minutes | 12 | about 570,000 |
| After changing `language` | about 2 minutes | 1 | about 26,000 |

Later runs re-send only the batches whose files changed, plus one synthesis call. Use `include` and `exclude` to keep large folders out.

## Configuration

`ai-system-flow.config.json`:

| Option | Default | Meaning |
|---|---|---|
| `agent` | `"codex"` | Agent used for analysis. Only Codex CLI is supported. |
| `language` | `"en"` | Language of the web view and of the agent's descriptions: `"en"` or `"ko"` (`"KR"`, `"ko-KR"`, `"US"` are accepted too). Changing it re-runs only the final synthesis step; code, paths, and ids stay as written. |
| `include` | `["."]` | Folders or files to read, relative to the project folder. |
| `exclude` | dependencies, build output, lockfiles, tests, `docs`, licenses, changelogs, SVGs | Names or globs without `/` (`dist`, `*.test.*`) match a file or folder at any depth. Entries with `/` (`docs/generated`) match that path from the project root. |
| `respectGitignore` | `true` | Also skip what the project's `.gitignore` files ignore. |
| `limits.maxFileBytes` | `100000` | Files larger than this are skipped. |
| `limits.maxTotalBytes` | `3000000` | Reading stops once this much text has been collected. |
| `port` | `4317` | Local web view port. |

## What is read and sent

- Only regular text files under `include` are read. ai-system-flow never runs Git, never reads `.git`, never follows symlinks, and never leaves the project folder. `.gitignore` files are read as plain text.
- Likely secret files (`.env`, `*.pem`, `*.key`, `.npmrc`, ...) are skipped, and common token formats are redacted before sending.
- The web view's **Coverage** tab lists every analyzed file and every skipped path with the reason.
- File contents are sent to Codex, which processes them in OpenAI's cloud under your ChatGPT account. ai-system-flow has no server of its own and stores no credentials; authentication is handled by the official Codex CLI. The web view is served only on `127.0.0.1`.
- Codex runs with shell, web search, plugins, and user config disabled, in an empty read-only working folder. The run is aborted if the model attempts any tool call.

## How analysis works

1. Files are split into batches with line numbers.
2. For each batch, Codex extracts components, relations, and entrypoints, each with a cited `file:line` and an exact quote.
3. ai-system-flow checks each citation against the file it sent. Facts whose quote does not exist at the cited line are discarded.
4. Codex synthesizes the architecture and the main workflows from the remaining facts only.
5. Connections and steps backed by a checked citation are shown as **Cited in code**; the rest as **Inferred**. A citation proves that the quoted line exists, not that the agent's interpretation of it is correct, so review the result like any other generated documentation.

## Requirements

- Node.js 20 or later
- [Codex CLI](https://github.com/openai/codex) (`npm install -g @openai/codex`) signed in with ChatGPT
- macOS, Linux, or Windows. Tests run in CI on Linux and Windows, including how Codex is started on Windows, and locally on macOS; full analyses have been run on macOS.

## Contributing

Issues and pull requests are welcome. If you build on ai-system-flow or change it in your own copy, I would be glad to hear about it in an issue or pull request. This is a request, not a license condition.

```sh
npm test
```

## License

Licensed under the [Apache License 2.0](LICENSE). Redistributions must keep the [NOTICE](NOTICE) file and mark modified files as changed.
