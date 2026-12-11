# Open-source pull request CI trigger practices

## 1. What 13 real repositories actually run

### Takeaway

**Observed 2026-12-11 UTC**, from default-branch HEAD snapshots dated September–December 2026, pinned below by commit. The sample is purposive: seven large ecosystems (Node, npm, TypeScript, Vite, ESLint, Rust, Next.js), Prettier, and five smaller/focused Node packages (Commander, yargs, Chalk, Execa, is-online). This is a survey of ordinary build/test workflows plus relevant exceptions, not a census of every scheduled, release, or security job. Matrix counts are expanded configurations of the named suites, not workflow-wide job totals. “No gate observed” means no gate in the inspected primary CI, not a claim about permission settings, fork approvals, or all external checks. YAML blocks are verbatim excerpts, sometimes noncontiguous where explicitly indicated; links provide full context.

### Cited Findings

#### 1. Node.js — `nodejs/node` (2026-12-11)

[macOS trigger, cancellation, and job](https://github.com/nodejs/node/blob/d4ccdf2541024f81389049d950008f527edf4415/.github/workflows/test-macos.yml#L3-L81), selected excerpt:

```yaml
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
    paths-ignore:
      - '**.md'
      - '**.nix'
```

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.head_ref || github.run_id }}
  cancel-in-progress: true
```

- macOS ignores `doc/**`, `**.md`, various non-macOS paths, with an exception for its own workflow; Linux excludes `README.md` but **not** `doc/**` or all Markdown. Both mirror their filters for pushes to `main`, `canary`, and `vN.x[-staging]` branches. Linux has two Ubuntu 24.04 runner configurations (x64 and arm64); macOS one `macos-15`; neither has a Node-version axis (building/testing Node itself). Both test jobs use `if: github.event.pull_request.draft == false`; `ready_for_review` activates them when readiness changes. Repeated PR updates share a head-ref group; pushes fall back to unique `run_id` and do not cancel each other. [Linux YAML](https://github.com/nodejs/node/blob/d4ccdf2541024f81389049d950008f527edf4415/.github/workflows/test-linux.yml#L3-L62) · [macOS YAML](https://github.com/nodejs/node/blob/d4ccdf2541024f81389049d950008f527edf4415/.github/workflows/test-macos.yml#L3-L81)
- Docs/lint workflows still trigger on PRs with no path filter and push to `main`/release lines; docs build uses one Node `lts/*` and the draft guard. The collaborator guide says green Actions CI is required; full Jenkins CI is only additionally required for changes that affect the binary, since Actions does not cover every supported environment. `needs-ci` classifies, `request-ci`/`resume-ci` and an approved, mergeable PR drive scheduled Jenkins handling. A new PR commit after a Jenkins run requires fresh Jenkins CI when applicable. Custom scheduled **Commit Queue** via `commit-queue` label, not GitHub `merge_group`. [Docs YAML](https://github.com/nodejs/node/blob/d4ccdf2541024f81389049d950008f527edf4415/.github/workflows/doc.yml#L1-L34) · [Linters YAML](https://github.com/nodejs/node/blob/d4ccdf2541024f81389049d950008f527edf4415/.github/workflows/linters.yml#L1-L25) · [Collaborator guide](https://github.com/nodejs/node/blob/d4ccdf2541024f81389049d950008f527edf4415/doc/contributing/collaborator-guide.md#L272-L336) · [Auto-start YAML](https://github.com/nodejs/node/blob/d4ccdf2541024f81389049d950008f527edf4415/.github/workflows/auto-start-ci.yml#L9-L50) · [Queue YAML](https://github.com/nodejs/node/blob/d4ccdf2541024f81389049d950008f527edf4415/.github/workflows/commit-queue.yml#L6-L16) · [Queue guide](https://github.com/nodejs/node/blob/d4ccdf2541024f81389049d950008f527edf4415/doc/contributing/commit-queue.md)

#### 2. npm CLI — `npm/cli` (2026-12-08)

[Core CI trigger](https://github.com/npm/cli/blob/6233734922ff4b9877212ced0b611edaf422efed/.github/workflows/ci.yml#L1-L26):

```yaml
on:
  workflow_dispatch:
  pull_request:
    paths-ignore:
      - docs/**
      - smoke-tests/**
      - mock-globals/**
      - mock-registry/**
      - workspaces/**
  push:
    branches:
      - latest
      - release/v*
    paths-ignore:
      - docs/**
      - smoke-tests/**
      - mock-globals/**
      - mock-registry/**
      - workspaces/**
```

[Docs workspace trigger](https://github.com/npm/cli/blob/6233734922ff4b9877212ced0b611edaf422efed/.github/workflows/ci-npmcli-docs.yml#L5-L18):

```yaml
  pull_request:
    paths:
      - docs/**
  push:
    branches:
      - latest
      - release/v*
    paths:
      - docs/**
```

- Docs-directory-only skips core, not all CI: separate docs lint, test and `compare-docs`; unfiltered PR commitlint also runs (`opened`, `reopened`, `edited`, `synchronize`). A root README edit is not under `docs/**`. Core and docs are template-generated, dispatchable and weekly scheduled. Core `test` is **18** cells on both PR and `latest` (Linux/macOS/Windows × minimum and floating versions for each of 22/24/26, with all six Intel macOS entries excluded); docs `test` is **3** cells (same three OS, Node 26.x). No cancellation, draft/label gate or native queue trigger in the cited workflows; tests restrict repository owner to `npm`. [Core matrix](https://github.com/npm/cli/blob/6233734922ff4b9877212ced0b611edaf422efed/.github/workflows/ci.yml#L62-L101) · [Docs matrix/comparison](https://github.com/npm/cli/blob/6233734922ff4b9877212ced0b611edaf422efed/.github/workflows/ci-npmcli-docs.yml#L54-L151) · [PR YAML](https://github.com/npm/cli/blob/6233734922ff4b9877212ced0b611edaf422efed/.github/workflows/pull-request.yml#L3-L39)

#### 3. TypeScript — `microsoft/TypeScript` (2026-12-10)

[Primary CI trigger](https://github.com/microsoft/TypeScript/blob/146917f31206688ff52423ab1a236d5d238c8a9c/.github/workflows/ci.yml#L1-L17):

```yaml
on:
  push:
    branches: [main, main-ts7, ts7-release, 'release-*', 'weswigham/*']
  pull_request:
    branches: [main, main-ts7, ts7-release, 'release-*', 'weswigham/*']
  merge_group:
    branches: [main, main-ts7, ts7-release, 'release-*', 'weswigham/*']
```

- No docs filter, draft guard, label gate, or concurrency cancellation in primary CI. The main `test` matrix (Go implementation with Node `lts/*` tooling, not a Node-version sweep) defines **8** configurations on upstream main push, **7** on PR, **2** on `merge_group`; `test-extra` adds **3/2/1**, respectively. PR drops macOS; merge queue keeps Linux standard/noembed and drops Windows, arm and special modes. Merge groups also skip some nonmatrix jobs, use fail-fast, and have a `required` aggregator accepting only success/skipped dependencies. Separate `PR build` dispatch takes a PR number (also supports a bot), not a gate on automatic CI. [Main matrix and Node setup](https://github.com/microsoft/TypeScript/blob/146917f31206688ff52423ab1a236d5d238c8a9c/.github/workflows/ci.yml#L95-L157) · [Extra matrix](https://github.com/microsoft/TypeScript/blob/146917f31206688ff52423ab1a236d5d238c8a9c/.github/workflows/ci.yml#L196-L230) · [Required job](https://github.com/microsoft/TypeScript/blob/146917f31206688ff52423ab1a236d5d238c8a9c/.github/workflows/ci.yml#L394-L418) · [Manual PR build](https://github.com/microsoft/TypeScript/blob/146917f31206688ff52423ab1a236d5d238c8a9c/.github/workflows/pr-build.yml#L1-L34)
- Native GitHub merge queue **confirmed** for `main`: active ruleset 23494611 returns `merge_queue` (squash, ALLGREEN, at most five entries to build) and requires `required` and `license/cla`; this is more than YAML support alone. [Public branch-rules API, observed 2026-12-11](https://api.github.com/repos/microsoft/TypeScript/rules/branches/main)

#### 4. Vite — `vitejs/vite` (2026-12-10)

[CI triggers and cancellation](https://github.com/vitejs/vite/blob/38cc8c97838c2744e3052dbf999025d40243f13b/.github/workflows/ci.yml#L16-L31):

```yaml
on:
  push:
    branches:
      - main
      - release/*
      - feat/*
      - fix/*
      - perf/*
      - "v[0-9]+" # v1, v2, ...
      - "v[0-9]+.[0-9]+" # v4.0, v4.1, ...
  pull_request:
  workflow_dispatch:

concurrency:
  group: ${{ github.workflow }}-${{ github.event.number || github.sha }}
  cancel-in-progress: true
```

[Changed-files job and test gate](https://github.com/vitejs/vite/blob/38cc8c97838c2744e3052dbf999025d40243f13b/.github/workflows/ci.yml#L34-L74), two excerpts from the same file:

```yaml
    outputs:
      should_skip: ${{ steps.changed-files.outputs.only_changed == 'true' }}
```

```yaml
          files: |
            docs/**
            .github/**
            !.github/workflows/ci.yml
            packages/create-vite/template**
            **.md

  test:
    needs: changed
    if: needs.changed.outputs.should_skip != 'true'
```

- Heavy matrix skips if only matched files change (the CI YAML is deliberately excluded from the safe patterns); lint still runs, and there is a “Build & Test Passed or Skipped” job. Same **6** matrix cells on PR and main: Linux × 20/22/24/26 plus macOS and Windows × 26. PR cancellation is by PR number; different pushed SHAs do not supersede each other. No draft guard or `merge_group` in primary CI. Separate opt-in `/ecosystem-ci run` comment workflow checks permissions. [Matrix and gate](https://github.com/vitejs/vite/blob/38cc8c97838c2744e3052dbf999025d40243f13b/.github/workflows/ci.yml#L34-L74) · [Status and lint](https://github.com/vitejs/vite/blob/38cc8c97838c2744e3052dbf999025d40243f13b/.github/workflows/ci.yml#L141-L186) · [Ecosystem trigger](https://github.com/vitejs/vite/blob/38cc8c97838c2744e3052dbf999025d40243f13b/.github/workflows/ecosystem-ci-trigger.yml#L3-L55)

#### 5. ESLint — `eslint/eslint` (2026-12-09)

[Core CI YAML](https://github.com/eslint/eslint/blob/58a47acb02ff40c153f5b297849b0bb03042558c/.github/workflows/ci.yml#L1-L7); [docs YAML](https://github.com/eslint/eslint/blob/58a47acb02ff40c153f5b297849b0bb03042558c/.github/workflows/docs-ci.yml#L1-L11) repeats these events and adds `paths: [docs/**]` in block form to each:

```yaml
on:
    push:
        branches: [main]
    pull_request:
        branches: [main]
```

```yaml
    pull_request:
        branches: [main]
        paths:
            - "docs/**"
```

- Docs-only still runs the full core CI **plus** docs CI, not instead of it. `test_on_node`: **8** cells on either event; five Ubuntu versions (26.x, 24.x, 22.x, 20.x, 20.19.0), one extra Ubuntu 24.x transform-types variant, Windows/macOS one `lts/*` each. Separate browser/type/package-manager jobs; docs CI Linux Node 24 checks styles, site build and links. No draft/label gate, cancellation, or native merge queue trigger in these workflows. Ecosystem plugin matrix (eight plugins) is automatic on PR/main plus schedule and dispatch, not an opt-in PR label. [Core matrix/checks](https://github.com/eslint/eslint/blob/58a47acb02ff40c153f5b297849b0bb03042558c/.github/workflows/ci.yml#L12-L169) · [Docs checks](https://github.com/eslint/eslint/blob/58a47acb02ff40c153f5b297849b0bb03042558c/.github/workflows/docs-ci.yml#L16-L43) · [Ecosystem YAML](https://github.com/eslint/eslint/blob/58a47acb02ff40c153f5b297849b0bb03042558c/.github/workflows/ecosystem-tests.yml#L1-L39)

#### 6. Rust — `rust-lang/rust` (2026-12-10)

[CI trigger and concurrency](https://github.com/rust-lang/rust/blob/0b31cedb1872f972aeeb3189ed6e7d86e7b9bd25/.github/workflows/ci.yml#L10-L39), noncontiguous excerpts:

```yaml
on:
  push:
    branches:
      - automation/bors/auto
      - automation/bors/try
      - automation/bors/try-perf
  pull_request:
    branches:
      - "**"
```

```yaml
  group: ${{ github.workflow }}-${{ ((github.ref == 'refs/heads/automation/bors/try-perf' || github.ref == 'refs/heads/automation/bors/try') && github.sha) || github.ref }}
  cancel-in-progress: true
```

- No docs-path exclusion or draft/label guard in primary CI: `citool` maps every PR event to `RunType::PullRequest`, not a changed-files classifier. **11** configured PR jobs, all Ubuntu (nine x64, two arm64); no Node axis. `main` push runs a separate post-merge analysis/publish workflow, **not** the expanded compiler matrix. The custom **Bors** gate runs the much larger pre-merge `auto` suite on its automation branch (dozens of Linux targets and macOS/Windows jobs, with unoverridden PR jobs auto-registered and channel conditions); quote from the YAML: “Main CI jobs that have to be green to merge a commit into the default branch.” `@bors try` defaults to two quick builds and may pick custom/optional jobs. Same PR or `auto` ref cancels older runs; try and try-perf use SHA so distinct requests can coexist on the shared branches. [Dynamic workflow](https://github.com/rust-lang/rust/blob/0b31cedb1872f972aeeb3189ed6e7d86e7b9bd25/.github/workflows/ci.yml#L46-L104) · [Event matching](https://github.com/rust-lang/rust/blob/0b31cedb1872f972aeeb3189ed6e7d86e7b9bd25/src/ci/citool/src/main.rs#L39-L64) · [PR/try/auto job lists](https://github.com/rust-lang/rust/blob/0b31cedb1872f972aeeb3189ed6e7d86e7b9bd25/src/ci/github-actions/jobs.yml#L118-L228) · [Auto registration](https://github.com/rust-lang/rust/blob/0b31cedb1872f972aeeb3189ed6e7d86e7b9bd25/src/ci/citool/src/jobs.rs#L118-L143) · [Post-merge YAML](https://github.com/rust-lang/rust/blob/0b31cedb1872f972aeeb3189ed6e7d86e7b9bd25/.github/workflows/post-merge.yml#L1-L16)

#### 7. Next.js — `vercel/next.js` (2026-12-10)

[Build/test YAML](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_test.yml#L3-L13):

```yaml
on:
  push:
    branches: ['canary', 'releases/**']
  pull_request:
    types: [opened, synchronize]

concurrency:
  # Limit concurrent runs to 1 per PR,
  # but allow concurrent runs on push if they potentially use different source code
  group: ${{ github.event_name == 'pull_request' && format('{0}-pr-{1}', github.workflow, github.ref_name) || format('{0}-sha-{1}', github.workflow, github.sha) }}
  cancel-in-progress: true
```

- No trigger filter. `changes` runs `node scripts/run-for-change.mjs --not --type docs --exec echo 'false'` and outputs `docs-only: ${{ steps.docs-change.outputs.DOCS_ONLY != 'false' }}`; native builds and most heavy suites use `if: ${{ needs.changes.outputs.docs-only == 'false' }}` or a compound form. Classifier includes `docs`, `errors`, examples, selected readmes/config etc., not all Markdown blindly. JS build/lint and link validation remain; bundled Markdown is tested separately on matching changes. `thank you, next` aggregates success/skip and rejects failures/cancellations; the public canary rules API confirms that it and `thank you, build` are required, and reports no native merge queue rule at lookup. [Detector and build gates](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_test.yml#L32-L159) · [Classifier](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/scripts/run-for-change.mjs#L8-L59) · [Lint/docs validation](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_test.yml#L226-L304) · [Aggregate status](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_test.yml#L1348-L1395) · [Canary rules API](https://api.github.com/repos/vercel/next.js/rules/branches/canary)
- Ordinary code-change unit suites use **6** cells on PR and `canary`: Node `[20, 22, 24]` on Linux arm64 and Windows. Integration is multiple sharded suites, not a single OS×Node matrix: e.g. Webpack dev has 10 default React shards on qualifying unlabeled PRs vs 20 with React 18 enabled by `run-react-18-tests` or on qualifying push. PR-only `turbopack-only` classification can omit Webpack; `Rspack` label enables those suites on PRs, likewise enabled by release detection. Adding a label alone does **not** trigger build/test (`labeled` is absent); no draft guard, no `ready_for_review` or `reopened` for this workflow. Some jobs also consult a stacked-PR optimizer. [Unit Linux](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_test.yml#L741-L759) · [Unit Windows](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_test.yml#L818-L837) · [Reusable default Linux runner](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_reusable.yml#L73-L77) · [PR/branch and label gates](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_test.yml#L90-L116) · [Dev matrix](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_test.yml#L991-L1011) · [Stack optimizer](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/pr_stack_optimizer.yml)
- Parallel `build-and-deploy`: same PR types, canary/release pushes plus `v*` tags and dispatch; docs-only PR automatic preview can skip while canary/release still stage, and dispatch can force preview. The non-PR concurrency key includes **ref and SHA** expressly so branch and tag runs of one SHA cannot cancel each other. [Deploy trigger/cancel](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_deploy.yml#L4-L23) · [Deploy target](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_deploy.yml#L70-L124)

#### 8. Prettier — `prettier/prettier` (2026-12-10)

[Dev YAML](https://github.com/prettier/prettier/blob/acd7b3e2aaa6b66a7326d57c57f3f2057ab027b4/.github/workflows/dev-test.yml#L3-L18), shared policy with Prod and Lint (noncontiguous excerpt):

```yaml
on:
  push:
    branches:
      - main
      - next
      - v*
      - patch-release
      - "!renovate/**"
  pull_request:
```

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true
```

- Docs changes run Dev, Prod and Lint; same matrices on PR and main, no draft/label gate, manual event or native merge queue event in those workflows. **8** Dev Node cells (Linux/macOS/Windows × 22/26, Linux +24/27); **12** Prod Node cells (6 nominal cells, swap Mac Node 14 to Intel, plus six Linux versions 16/18/20/22/24/27), plus **3** Prod browser cells. A workflow-ref key cancels stale PR runs **and** overlapping main-branch runs. A *different* workflow, Release Script Test, uses path inclusion for `scripts/release/**` and its workflow file; that does not make documentation skip primary CI. [Dev matrix](https://github.com/prettier/prettier/blob/acd7b3e2aaa6b66a7326d57c57f3f2057ab027b4/.github/workflows/dev-test.yml#L21-L50) · [Prod trigger](https://github.com/prettier/prettier/blob/acd7b3e2aaa6b66a7326d57c57f3f2057ab027b4/.github/workflows/prod-test.yml#L3-L18) · [Prod Node matrix](https://github.com/prettier/prettier/blob/acd7b3e2aaa6b66a7326d57c57f3f2057ab027b4/.github/workflows/prod-test.yml#L50-L88) · [Prod browser matrix](https://github.com/prettier/prettier/blob/acd7b3e2aaa6b66a7326d57c57f3f2057ab027b4/.github/workflows/prod-test.yml#L142-L162) · [Lint](https://github.com/prettier/prettier/blob/acd7b3e2aaa6b66a7326d57c57f3f2057ab027b4/.github/workflows/lint.yml#L1-L21) · [Release script test](https://github.com/prettier/prettier/blob/acd7b3e2aaa6b66a7326d57c57f3f2057ab027b4/.github/workflows/release-script-test.yml#L14-L28)

#### 9. Commander — `tj/commander.js` (2026-12-09)

[Tests YAML](https://github.com/tj/commander.js/blob/1000d9999b5390900577a46f7fd51e9f8a1ec9b5/.github/workflows/tests.yml#L1-L33), excerpts:

```yaml
on: [push, pull_request, workflow_dispatch]
```

```yaml
      matrix:
        node-version: [22.x, 24.x, 26.x]
        os: [ubuntu-latest, windows-latest, macos-latest]
```

- Any PR/default push/all other branch pushes; no paths/draft/label/merge-group gate or concurrency cancellation in test workflow. Manual dispatch alongside automatic CI. **9** test cells on both PR and default branch; a focused package can afford a broad matrix without event-specific rules. [Full test workflow](https://github.com/tj/commander.js/blob/1000d9999b5390900577a46f7fd51e9f8a1ec9b5/.github/workflows/tests.yml)

#### 10. yargs — `yargs/yargs` (2026-12-09)

[CI YAML](https://github.com/yargs/yargs/blob/aa68075f00fc97711b2086151298c911f4bdd203/.github/workflows/ci.yaml#L1-L16):

```yaml
on:
  push:
    branches:
      - main
  pull_request:
    types: [assigned, opened, synchronize, reopened, labeled]
```

- `labeled` and `assigned` are extra **rerun events**, not label gating: no label predicate. No docs filter, draft guard, cancellation, manual event or `merge_group` in CI. **7** executions on both PR and main: 3 Linux unit (20/22/24), 1 Linux updated direct dependencies (24), 1 Windows (24), 1 Linux Deno/Node 22 setup and 1 Linux coverage (22). [Full CI YAML](https://github.com/yargs/yargs/blob/aa68075f00fc97711b2086151298c911f4bdd203/.github/workflows/ci.yaml#L11-L72)

#### 11. Chalk — `chalk/chalk` (2026-10-22)

[CI YAML](https://github.com/chalk/chalk/blob/72110019e147683f60e13fa0ff5c14a0c27cd9fe/.github/workflows/main.yml#L1-L21):

```yaml
on:
  - push
  - pull_request
jobs:
  test:
    name: Node.js ${{ matrix.node-version }}
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        node-version:
          - 26
          - 22
```

- **2** test cells PR/default branch, no path/branch filtering (so docs runs), cancellation, draft/label/manual or queue event in CI. [Full workflow](https://github.com/chalk/chalk/blob/72110019e147683f60e13fa0ff5c14a0c27cd9fe/.github/workflows/main.yml)

#### 12. Execa — `sindresorhus/execa` (2026-11-18)

[CI YAML](https://github.com/sindresorhus/execa/blob/6f856d55bd3ea8b3f240a7fc4502d2ac50697eec/.github/workflows/main.yml#L1-L19):

```yaml
on:
  - push
  - pull_request
```

```yaml
      matrix:
        node-version:
          - 26
          - 24
          - 22
        os:
          - ubuntu
          - macos
          - windows
```

- **9** cells on both PR and default push; no docs path skip, draft/label/manual/queue gate or cancellation in CI. Node 26/Linux alone lints and runs Lychee link checking against Markdown and other paths; type/unit tests are not conditional on that platform/version. [Matrix](https://github.com/sindresorhus/execa/blob/6f856d55bd3ea8b3f240a7fc4502d2ac50697eec/.github/workflows/main.yml#L1-L19) · [Lint and links](https://github.com/sindresorhus/execa/blob/6f856d55bd3ea8b3f240a7fc4502d2ac50697eec/.github/workflows/main.yml#L29-L39)

#### 13. is-online — `sindresorhus/is-online` (2026-09-18)

[CI YAML](https://github.com/sindresorhus/is-online/blob/c9407e296ac539fdeeb2b54cc9e95c9da036d026/.github/workflows/main.yml#L1-L21):

```yaml
on:
  - push
  - pull_request
jobs:
  test:
    name: Node.js ${{ matrix.node-version }}
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        node-version:
          - 24
          - 20
```

- **2** cells PR/default branch, no path/branch filtering, concurrency cancellation, draft/label/manual or queue event in CI. [Full workflow](https://github.com/sindresorhus/is-online/blob/c9407e296ac539fdeeb2b54cc9e95c9da036d026/.github/workflows/main.yml)

### Inferences

- In this sample a plain `pull_request` trigger means a draft can run checks: it is not equivalent to “ready for review only.” If deferring work, the complete pattern is a job-level draft condition **and** `ready_for_review` in activity types (Node), not just one of the two. Next's `opened,synchronize` is narrower but not draft deferral. [Node](https://github.com/nodejs/node/blob/d4ccdf2541024f81389049d950008f527edf4415/.github/workflows/test-linux.yml#L3-L57) · [Next](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_test.yml#L3-L13)

### Gaps

- Negative findings are limited to examined workflows; branch protections, required checks, external CI, GitHub App behavior and fork approval settings are not inferred from YAML alone. Merge queues were confirmed for TypeScript (GitHub native) and for Node and Rust (custom integrations, not GitHub's native queue); no native trigger was observed for other listed CI workflows (some GitHub branch-rules calls were rate limited). Exact aggregate Next/Rust job count depends on conditions; cited counts are suites/configurations, not billable runs.

## 2. How common are these patterns in the sample?

### Takeaway

**Cancellation is common among the large projects but nowhere near universal. Skipping all CI for documentation is not the convention observed here.** Where projects omit heavy work, they still validate docs, run lint/metadata checks, or retain a passing/skipped status. All five focused Node package repositories simply run their normal tests for docs/README and use the same PR/default-branch coverage.

### Cited Findings

- **Triggers:** 13/13 primary CI workflows have `pull_request` and `push` (Rust pushes only to integration/try refs in the primary workflow). Every PR workflow includes `synchronize` explicitly or uses the `pull_request` defaults. Four focused packages run on unrestricted `push` (Commander/Chalk/Execa/is-online); yargs limits push to main. Branch/path scopes can change which same-repo commits produce both push and PR runs; workflow events themselves do not deduplicate. [Commander](https://github.com/tj/commander.js/blob/1000d9999b5390900577a46f7fd51e9f8a1ec9b5/.github/workflows/tests.yml#L1-L6) · [yargs](https://github.com/yargs/yargs/blob/aa68075f00fc97711b2086151298c911f4bdd203/.github/workflows/ci.yaml#L1-L9) · [Rust](https://github.com/rust-lang/rust/blob/0b31cedb1872f972aeeb3189ed6e7d86e7b9bd25/.github/workflows/ci.yml#L10-L20) · [GitHub PR event defaults](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request)
- **Superseded PR cancellation: 5/13 overall, 4/7 of the large group, 1/1 Prettier, 0/5 focused packages.** All five use `cancel-in-progress: true`, but keys differ: Node `head_ref || run_id`, Vite PR number or SHA, Next PR ref or SHA, Rust ref except SHA for try refs, Prettier ref. Only Rust `auto` and Prettier main cancel older runs on ordinary overlapping pushes to the same configured integration/default branch among this group; `run_id` and changing SHA do not. [Node](https://github.com/nodejs/node/blob/d4ccdf2541024f81389049d950008f527edf4415/.github/workflows/test-linux.yml#L37-L39) · [Vite](https://github.com/vitejs/vite/blob/38cc8c97838c2744e3052dbf999025d40243f13b/.github/workflows/ci.yml#L29-L31) · [Next](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_test.yml#L9-L13) · [Rust](https://github.com/rust-lang/rust/blob/0b31cedb1872f972aeeb3189ed6e7d86e7b9bd25/.github/workflows/ci.yml#L33-L39) · [Prettier](https://github.com/prettier/prettier/blob/acd7b3e2aaa6b66a7326d57c57f3f2057ab027b4/.github/workflows/dev-test.yml#L16-L18)
- **Docs savings: 4/13 show meaningful docs-only pruning of at least one primary code-test component**: npm uses workflow routing (ignore docs in core/include docs in workspace), Vite and Next use changed-file jobs, Node filters select suites only. **9/13 show no docs-only suppression of core tests** in their cited primary workflows, including ESLint, whose additive docs workflow is not a skip. **0/13 demonstrated a general skip-all-CI docs rule.** Definition matters: counting “docs skips *some* expensive work” is not counting “every Markdown PR skips the test matrix.” [npm core and docs](https://github.com/npm/cli/blob/6233734922ff4b9877212ced0b611edaf422efed/.github/workflows/ci.yml#L5-L26) · [Vite](https://github.com/vitejs/vite/blob/38cc8c97838c2744e3052dbf999025d40243f13b/.github/workflows/ci.yml#L34-L74) · [Next](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_test.yml#L32-L159) · [Node macOS](https://github.com/nodejs/node/blob/d4ccdf2541024f81389049d950008f527edf4415/.github/workflows/test-macos.yml#L3-L65) · [ESLint core](https://github.com/eslint/eslint/blob/58a47acb02ff40c153f5b297849b0bb03042558c/.github/workflows/ci.yml#L1-L7)
- **Matrix asymmetry is exceptional**, not the default. For ordinary code, the named PR/default-branch core matrices match in ten repos; TypeScript, Rust and Next have meaningful workflow-level differences (Next's *unit* matrices still match; some integration suites differ). Explicit draft deferral in primary tests appeared only in Node. Native queue confirmed only in TypeScript; Node and Rust are separate custom integrations. Labels/manual steps were mostly targeted exceptions (Jenkins, Bors try, Vite ecosystem, Next optional variants or previews), not a prerequisite for ordinary tests. [TypeScript](https://github.com/microsoft/TypeScript/blob/146917f31206688ff52423ab1a236d5d238c8a9c/.github/workflows/ci.yml#L95-L139) · [Rust](https://github.com/rust-lang/rust/blob/0b31cedb1872f972aeeb3189ed6e7d86e7b9bd25/src/ci/github-actions/jobs.yml#L118-L228) · [Next](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_test.yml#L991-L1011) · [Node](https://github.com/nodejs/node/blob/d4ccdf2541024f81389049d950008f527edf4415/doc/contributing/commit-queue.md) · [TypeScript native rules](https://api.github.com/repos/microsoft/TypeScript/rules/branches/main)

### Inferences

- For a small Node CLI, “run ordinary CI on each PR update and default-branch push, same modest matrix, including docs” is the best-supported conventional baseline in this sample. Add PR-scoped cancellation if overlap is costly, not because small projects universally do it. The npm analogue matters if docs are a distinct tested workspace; Vite/Next are closer analogues if the reason to skip is a heavy matrix with one stable gate. [Commander](https://github.com/tj/commander.js/blob/1000d9999b5390900577a46f7fd51e9f8a1ec9b5/.github/workflows/tests.yml) · [Chalk](https://github.com/chalk/chalk/blob/72110019e147683f60e13fa0ff5c14a0c27cd9fe/.github/workflows/main.yml) · [npm Docs](https://github.com/npm/cli/blob/6233734922ff4b9877212ced0b611edaf422efed/.github/workflows/ci-npmcli-docs.yml) · [Vite](https://github.com/vitejs/vite/blob/38cc8c97838c2744e3052dbf999025d40243f13b/.github/workflows/ci.yml#L141-L160) · [Next](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_test.yml#L1348-L1395)
- When a workflow owns a **required** check, prefer leaving the workflow triggered and skipping heavy jobs behind a stable aggregator, rather than adding a whole-workflow path filter without updating branch requirements. GitHub distinguishes workflow filtering (required check can remain pending) from conditional job skips; native queues need `merge_group` to report required Actions checks. [GitHub required-check troubleshooting](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/collaborating-on-repositories-with-code-quality-features/troubleshooting-required-status-checks) · [Next required gate](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_test.yml#L1348-L1395) · [TypeScript required gate](https://github.com/microsoft/TypeScript/blob/146917f31206688ff52423ab1a236d5d238c8a9c/.github/workflows/ci.yml#L394-L418)

### Gaps

- Not a probability sample: these counts are not ecosystem prevalence, and Execa/is-online are not independent maintainer cultures. Scheduled and paid-host/external systems are not included in denominators. Config shows that stale jobs can cancel, not how often pushes overlap or how much time/cost is saved. PR/default comparisons refer to inspected CI, not release workflows.

## 3. Why maintainers chose these policies

### Takeaway

Maintainers describe specific trade-offs: skip jobs that would do no work, keep checks that tie code to docs, and preserve feedback on drafts. Their actual implementations retain some verification rather than treating every documentation edit as risk-free.

### Cited Findings

- **Vite, merged 2024-08-15:** maintainer `sheremet-va` moved the changed-files condition before the test job so “we don't spin up useless jobs that will all be skipped anyway.” They also say skipped *jobs* are visible in the PR's CI section, unlike skipped *steps*, making it easier to tell whether the jobs ran. [PR #17855](https://github.com/vitejs/vite/pull/17855) · [Merged commit](https://github.com/vitejs/vite/commit/83355a6529092b3a576e2c24bbd8f9097f7ef569)
- **ESLint, merged 2024-01-11:** `nzakas` split docs tasks to help **non-docs** PRs finish faster. When a member proposed `paths-ignore: docs/**` for ordinary CI, `mdjermanovic` replied: “Some checks verify consistency between code and docs, so either change should trigger them and thus we'd need to split checks into more than 2 sets.” This is direct evidence against interpreting the split as a blanket core-CI bypass. [PR #17897](https://github.com/eslint/eslint/pull/17897) · [Paths-ignore suggestion](https://github.com/eslint/eslint/pull/17897#issuecomment-1867391427) · [Maintainer response](https://github.com/eslint/eslint/pull/17897#issuecomment-1867471759)
- **Node:** collaborator guide explains why a full Jenkins run is conditional on binary-affecting changes: “GitHub Actions CI does not cover all the environments supported by Node.js.” This establishes a documented baseline-plus-extra-coverage policy, not a stated reason for every macOS ignore glob. Queue YAML explains its scheduler rather than PR trigger is used because fork PRs would lack Jenkins secrets. [Testing and CI](https://github.com/nodejs/node/blob/d4ccdf2541024f81389049d950008f527edf4415/doc/contributing/collaborator-guide.md#L272-L288) · [Scheduler comment](https://github.com/nodejs/node/blob/d4ccdf2541024f81389049d950008f527edf4415/.github/workflows/commit-queue.yml#L8-L16)
- **Next.js:** changed-files code explicitly says agent evals/skills “do not affect the framework runtime” and should use the same lighter path as docs. Webpack CI comments cite budget for dropping React 18 on ordinary PRs; workflow-level concurrency comments explicitly preserve distinct pushed source revisions; deployment workflow additionally preserves independent branch/tag triggers of the same release commit. These are local rationales, not a blanket claim that every docs change is safe. [Classifier comment](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/scripts/run-for-change.mjs#L22-L29) · [Engine-matrix comment](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_test.yml#L1003-L1011) · [CI concurrency comment](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_test.yml#L9-L13) · [Deploy concurrency comment](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/.github/workflows/build_and_deploy.yml#L16-L23)
- **Rust:** YAML explains try/perf jobs use SHA grouping because separate tests on the same automation branch should coexist. Separately, infrastructure declined a draft-skip proposal in 2020; `Mark-Simulacrum` argued for early feedback and noted contributors differ on when they want it. This is historical rationale, consistent with current no-draft-guard YAML, not contemporary docs-only rationale. [Concurrency comment](https://github.com/rust-lang/rust/blob/0b31cedb1872f972aeeb3189ed6e7d86e7b9bd25/.github/workflows/ci.yml#L33-L39) · [Draft-skip proposal](https://github.com/rust-lang/rust/pull/76272) · [Early-feedback response](https://github.com/rust-lang/rust/pull/76272#issuecomment-686475001) · [Infra decision](https://github.com/rust-lang/rust/pull/76272#issuecomment-689601821)

### Inferences

- Separate checks by *what can invalidate them*, not by a loose `*.md` label. ESLint's code/docs consistency and Next's bundled documentation illustrate why a docs-directory PR may still need project-aware validation. Whole-workflow filters work well when tests belong to a genuinely separate component (npm's docs workspace); an always-started workflow with conditional jobs better preserves status reporting for cross-cutting CI. [ESLint review](https://github.com/eslint/eslint/pull/17897#issuecomment-1867471759) · [Next bundled-docs inputs](https://github.com/vercel/next.js/blob/9218a46e489535377ea106fa1bb5161201795d2c/scripts/run-for-change.mjs#L48-L59) · [npm docs YAML](https://github.com/npm/cli/blob/6233734922ff4b9877212ced0b611edaf422efed/.github/workflows/ci-npmcli-docs.yml#L5-L18) · [Vite PR](https://github.com/vitejs/vite/pull/17855)

### Gaps

- No first-person explanation was verified for why the five focused packages leave docs CI unfiltered; only their actual checked-in policies are evidence. No measured savings were given in the cited Vite/ESLint rationale. The findings should not be used to claim that maintainers intentionally rejected any alternative unless a cited discussion says so.
