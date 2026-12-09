# Troubleshooting

Problems met while developing ai-system-flow, how they were diagnosed, and what fixed them.
For contributors; this folder is not published to npm.

## Entries

| File | Area | Summary | Date |
|---|---|---|---|
| [agent-claude-model-needs-usage-credits.md](agent-claude-model-needs-usage-credits.md) | agent-claude | Claude Code's account default model needed usage credits; pass a model, `sonnet` by default. | 2026-12-08 |
| [ci-macos-jobs-stay-queued.md](ci-macos-jobs-stay-queued.md) | CI | macOS jobs stay queued with no runner (GitHub's macOS arm64 shortage); macOS out of CI until it is fixed. | 2026-12-08 |

## Adding an entry

- One problem per file: `docs/troubleshooting/<area>-<short-problem-name>.md`, lowercase
  kebab-case in English, for example `ci-macos-jobs-stay-queued.md` or
  `claude-model-needs-usage-credits.md`.
- Area prefixes: `ci`, `agent-codex`, `agent-claude`, `scan`, `analysis`, `server`, `web`,
  `release`. Add a new prefix only when none fits.
- Add a row to the table above, newest first.
- Use the template below. Keep every section; write "None" when a section does not apply.
  Name only file paths and field names for secrets, never values.

## Template

```markdown
# <Problem in one line>

| | |
|---|---|
| Area | <ci, agent-claude, ...> |
| First seen | <YYYY-MM-DD>, <PR, issue, or run link> |
| Status | <Resolved / Workaround / Open> |

## Symptom

What was observed, with the exact message or state.

## Diagnosis

How to tell this problem apart from similar ones, with the commands to run.

## Cause

The root cause, and how certain it is (confirmed or inferred).

## Fix

Steps that resolve it.

## Prevention

What would avoid it next time, or "None".

## Record

Timeline of the occurrence and the evidence used to rule out other causes.
```
