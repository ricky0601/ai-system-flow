# flowvellum

Visualize local project architecture and workflows with your own AI agent.

Flowvellum reads a local project folder, asks **your** agent to map its architecture and system workflows, and shows the result in a local web view. Every connection links to the source lines the agent cited.

## Usage

```sh
npm install --save-dev flowvellum
npx flowvellum init          # creates flowvellum.config.json
npx flowvellum agent login   # signs in to Codex with your ChatGPT account
npx flowvellum start         # analyzes the project and opens http://127.0.0.1:4317
```

`flowvellum start --reuse` shows the last saved analysis (`.flowvellum/analysis.json`) without calling the agent again. Add `.flowvellum/` to `.gitignore`.

## Configuration

`flowvellum.config.json`:

| Option | Default | Meaning |
|---|---|---|
| `agent` | `"codex"` | Agent used for analysis. Only Codex CLI is supported. |
| `language` | `"en"` | Language of the web view and of the agent's descriptions: `"en"` or `"ko"` (`"KR"`, `"ko-KR"`, `"US"` are accepted too). Changing it re-runs only the final synthesis step; code, paths, and ids stay as written. |
| `include` | `["."]` | Folders or files to read, relative to the project folder. |
| `exclude` | dependencies, build output, lockfiles, tests, `docs`, licenses, changelogs, SVGs | Names or globs without `/` (`dist`, `*.test.*`) match a file or folder at any depth. Entries with `/` (`docs/generated`) match that path from the project root. |
| `limits.maxFileBytes` | `100000` | Files larger than this are skipped. |
| `limits.maxTotalBytes` | `3000000` | Reading stops once this much text has been collected. |
| `port` | `4317` | Local web view port. |

## What is read and sent

- Only regular text files under `include` are read. Flowvellum never runs Git, never reads `.git`, never follows symlinks, and never leaves the project folder.
- Likely secret files (`.env`, `*.pem`, `*.key`, `.npmrc`, ...) are skipped, and common token formats are redacted before sending.
- The web view's **Coverage** tab lists every analyzed file and every skipped path with the reason.
- File contents are sent to Codex, which processes them in OpenAI's cloud under your ChatGPT account. Flowvellum itself runs no server and stores no credentials; authentication is handled by the official Codex CLI.
- Codex runs with shell, web search, plugins, and user config disabled, in an empty read-only working folder. The run is aborted if the model attempts any tool call.

## How analysis works

1. Files are split into batches with line numbers.
2. For each batch, Codex extracts components, relations, and entrypoints, each with a cited `file:line` and an exact quote.
3. Flowvellum checks each citation against the file it sent. Facts whose quote does not exist at the cited line are discarded.
4. Codex synthesizes the architecture and the main workflows from the remaining facts only.
5. Connections and steps backed by a checked citation are shown as **Cited in code**; the rest as **Inferred**. A citation proves that the quoted line exists, not that the agent's interpretation of it is correct, so review the evidence for important decisions.

## Requirements

- Node.js 20 or later
- [Codex CLI](https://github.com/openai/codex) (`npm install -g @openai/codex`) signed in with ChatGPT
- Tested on macOS. Windows is not supported yet.

## Development

```sh
npm test
```
