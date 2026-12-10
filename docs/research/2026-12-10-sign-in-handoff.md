# Handoff: restore `agent login` as a thin launcher (2026-12-10)

Research behind this: `docs/research/2026-12-10-agent-sign-in.md`.

## Decision (agreed with the maintainer; recorded in https://github.com/ricky0601/ai-system-flow/issues/12#issuecomment-7572435001)

Reverse decision A of #12 in part: keep `agent login`, but as an **optional** thin launcher.

- `init` and `start` stay the required commands. `start` only checks sign-in, never starts it.
- `agent login` is run only when not signed in or signed in with the wrong account. README must
  present it as optional, not as a quick-start step.
- It runs the agent's own sign-in command, attached to the terminal, in an empty temporary folder,
  with the same cleaned environment as analysis runs, without a shell:
  - Codex: `codex login` (`--device-auth` kept)
  - Claude Code: `claude auth login --claudeai`
  - Antigravity CLI: `agy acp --login` (documented sign-in-only command: paste a code, then it
    exits). No TUI driving, no `/exit`.
- Failure messages name both `ai-system-flow agent login` and the agent's own command.
- Keep the attached process handling minimal: wait for the child, then clean up. Revisit how much
  of the old signal forwarding is needed; do not restore it wholesale.
- Why: the reason #12 gave (driving agy's TUI) is gone with `agy acp --login`; the launcher
  restores the empty folder and cleaned environment the manual instructions lost (#14 review);
  spawning without a shell avoids the PowerShell quoting problem; 0.2.0 users keep `agent login`,
  so 0.3.0 has no breaking change.
- Record the reversal in the commit message as well (done on #12).

## Step 1: verify with a real, signed-in agy (the maintainer checks this by hand)

1. `agy acp --login` signs in and exits by itself.
2. The login it writes is used by `agy usage --json` and by a print-mode analysis run.
3. With a saved `modelProvider: "gemini"` and `GEMINI_API_KEY` removed, does it still sign in?
   Does `agy acp --login` accept `--settings '{"modelProvider":""}'` (issue
   google-antigravity/antigravity-cli#1929 reported `agy acp` rejected it on 1.5.18)?
4. Does it offer or distinguish personal vs Workspace/Cloud accounts?
5. Version tested (current tested range: 1.5.27 or later 1.5.x). Windows if possible.

If step 1 fails: merge #15 as it is and keep manual instructions.

## Step 2: rework PR #15 (branch `fix/sign-in-guidance`, open, not merged)

Keep: test commits (recovery messages, Claude hints), dead-code cleanup in `process.js` (re-check
once the attached path returns), fake Codex tightening, README correction that the agy check
cannot tell a Cloud project sign-in apart, Windows smoke test structure.
Replace: the manual agy sign-in message and README block (empty folder, env list, PowerShell
Legacy wrapper) with the restored `agent login`.
Self-review before merge (four reviewers, as for #11 and #14). Do not merge without review.

## Step 3: release 0.3.0

`main` currently contains #14's broken PowerShell instruction: do not release until step 2 lands.
Then `npm version minor`, `git push --follow-tags`, and edit the release notes (agy support,
`~/.gemini` caveats, personal Google account).

## State at handoff

- main `8e0dbaf` (#11 agy support, #14 removal merged; #12 closed by #14).
- PR #15 open on `fix/sign-in-guidance` (`18e0c95`), CI green, self-reviewed.
- Issue #13 (Ctrl+Z) open; land after the attached path is settled.
- Issue #3 open (umbrella: more agent CLIs).
- `docs/research/` files are committed on `fix/sign-in-guidance` (PR #15).
