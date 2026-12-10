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

### Results (agy 1.5.27, macOS, personal Gmail account, 2026-12-10)

Run with a launcher equivalent to the plan: new empty temp folder, `antigravityEnv()`, attached
stdio, no shell, `HOME` pointed at a fresh temp folder.

| Check | Result |
|---|---|
| Fresh `HOME` is signed out | Yes: `usage --json` exits 1 with the sign-in message. Login state lives under `HOME`, not the keychain: `~/.gemini/antigravity-cli/antigravity-oauth-token` (mode 0600). |
| 1. `agy acp --login` exits by itself | Yes. Prints a Google OAuth link, takes the pasted code, prints "Logged in as ...", exit 0. No TUI, no `/exit`. |
| 2. Login used by status and analysis | Yes. `usage --json` returns `SUCCESS`, `num_turns: 0`, `command.name: "usage"`; `agent status` reports signed in; `start` analyzed a one-file project end to end (2 agent calls). |
| 3. Run again when signed in | Starts a new sign-in (prints a new link); it does not check the existing login. `agent login` should check status first and skip agy when already signed in correctly. |
| 4. Ctrl+C before the code | No agy process left; the existing login stays valid. The terminal's SIGINT also reached the launcher (node) and killed it before cleanup, leaving its temp folder: the real launcher must survive SIGINT while agy runs, then clean up. |
| 5a. Saved `modelProvider: "gemini"`, no `GEMINI_API_KEY`, plain `agy acp --login` | Starts the sign-in normally: no override needed. |
| 5b. `agy --settings '{"modelProvider":""}' acp --login` | Also starts the sign-in: the global flag is accepted before the subcommand. |
| 5c. `agy acp --settings ... --login` | Rejected: `flags provided but not defined: -settings`, exit 1. |
| 6. Account type | After a personal sign-in, `~/.gemini/antigravity-cli/cache/acp-auth-state.json` holds `{"methodId":"oauth-personal"}` (undocumented file). Workspace/Cloud accounts not tested. |
| Windows | Not tested. |

Conclusion: step 1 passed. Use `agy acp --login` without settings.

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
- Step 1 verified on macOS (results above); next is step 2 in a new session.

## Step 2 progress

- `326cfa6` on `fix/sign-in-guidance` (local, not pushed): `agent login` restored as described
  above; `npm test` passes on macOS. `ci/windows-smoke.mjs` now runs the attached sign-in for
  all three agents instead of the per-shell agy commands; not yet run on Windows.
- Four-reviewer self-review done (NEEDS_FIXES). Fixed on the branch: no shell for sign-in,
  both commands in failure messages, agy unverified-check message, wait after a kill error,
  stronger tests, Codex env names in any case, Codex/Claude status in an empty folder, README
  Cloud billing wording. Rejected: agy Cloud account switching (user's job), child-only signal
  as interruption. Split out: #16 (project-local agent executables).
- Remaining: Windows CI green on the pushed fixes, then merge #15; PR title still describes the
  old PowerShell guidance.
