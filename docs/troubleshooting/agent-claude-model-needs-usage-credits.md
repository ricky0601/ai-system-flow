# Claude Code stops because the default model needs usage credits

| | |
|---|---|
| Area | agent-claude |
| First seen | 2026-12-08, while testing #2 (PR #5) |
| Status | Resolved in PR #5 |

## Symptom

`ai-system-flow start` with `"agent": "claude"` on a Claude Pro account stopped at the first
extraction batch:

```
Error: Claude Code exited with an error: Fable 5.2 requires usage credits. Switch to another
model, or manage usage credits at https://claude.ai/settings/usage?from=cc_cli_limit_message,
to continue.
```

No usage was billed: Claude Code refused the request before sending it.

## Diagnosis

Find out which model the run used. The `system`/`init` event of the stream reports it. Run this
in an empty folder with the same isolation flags as `claudeArgs` in `src/agents/claude.js`:

```sh
echo 'Reply {"a":"ok"}' | claude -p --safe-mode --setting-sources '' \
  --settings '{"disableAllHooks":true}' --strict-mcp-config --tools '' \
  --disable-slash-commands --no-session-persistence \
  --json-schema '{"type":"object","properties":{"a":{"type":"string"}},"required":["a"]}' \
  --output-format stream-json --verbose | grep '"subtype":"init"'
```

- `"model":"claude-fable-5-2"` with no `--model` flag: the account default needs usage
  credits. This is the problem described here.
- Adding `--model sonnet` succeeds: the login and isolation are fine.
- A similar-looking error, `There's an issue with the selected model (opus-5.5). It may not
  exist...`, is a different problem: the model name is wrong. Use an alias (`sonnet`, `opus`,
  `haiku`) or a full name such as `claude-opus-5-5`.

The `model` key in `~/.claude/settings.json` was also `"fable"`, but it is not the cause:
`--setting-sources ''` ignores user settings. A temporary home with `"model": "haiku"` showed
the user setting applied without the flag and ignored with it.

## Cause

Confirmed: without `--model`, Claude Code uses the account's runtime default model, which was
Fable 5.2 for this account. On the Pro plan, Fable 5.2 needs usage credits. The isolation flags
correctly ignore the user's own model setting, so users could not pick another model at all.

## Fix

PR #5 adds the `model` option to `ai-system-flow.config.json`. When it is `null`, Claude Code
runs with `sonnet`, which every Claude plan includes. Users who want another model set it
explicitly:

```json
{ "agent": "claude", "model": "opus" }
```

A model that needs usage credits now stops with: `The model "<model>" needs usage credits on
your Claude plan. Set "model" in ai-system-flow.config.json to a model your plan includes, such
as "sonnet".`

## Prevention

- Never rely on an agent CLI's account default model. Pass the model explicitly, with a default
  that every subscription tier includes.
- If usage credits are turned on, a model outside the plan consumes them instead of stopping.
  The README notes this for the `model` option.

## Record

2026-12-08, Claude Code 2.1.322 on macOS, Claude Pro account:

- The first real run with the #2 branch stopped with the error above, after reading 36 files
  into 2 batches.
- In a temporary home, a user setting of `"model": "haiku"` was applied without
  `--setting-sources ''` and ignored with it, so the user setting was ruled out.
- With the real account and the isolation flags, the init event reported `claude-fable-5-2`
  and the result was the usage-credits error. With `--model sonnet`, the same command returned
  `{"a":"ok"}` (`apiKeySource: none`).
- After the `model` option was added, two full analyses with `"model": "opus"` finished in 64
  and 70 seconds.
