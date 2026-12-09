# macOS jobs stay queued in the test workflow

| | |
|---|---|
| Area | ci |
| First seen | 2026-12-08, PR #5, run 48184746618 |
| Status | Workaround (macOS out of CI until GitHub's macOS runners are reliable) |

## Symptom

In the `test` workflow, the Ubuntu and Windows jobs finish within a minute, while
`test (macos-latest, 20)` and `test (macos-latest, 22)` stay `queued` with no runner assigned.
Normally a macOS job starts within seconds and takes 10–20 seconds.

Each stuck job carries this notice annotation:

> Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.

Left alone, GitHub cancels the job after 15 minutes with the annotation "The job was not
acquired by Runner of type hosted even after multiple attempts." The job has `runner_id` 0, an
empty `runner_name`, and no steps.

## Diagnosis

A queued job has not started: no runner has been assigned and the repository has not been
checked out, so nothing in the repository can cause it. Workflow errors look different: a YAML
error or an unknown `runs-on` label fails the run immediately (startup failure), and a failing
test fails the job after it starts.

Check these before suspecting the workflow:

```sh
# Job state and runner: status "queued" with runner_id 0 means no runner was assigned
gh api repos/ricky0601/ai-system-flow/actions/runs/<run-id>/jobs \
  --jq '.jobs[] | [.name, .status, .conclusion, .runner_id, .started_at] | @tsv'

# The capacity notice, or "not acquired by Runner" after the 15-minute cancel
gh api repos/ricky0601/ai-system-flow/check-runs/<job-id>/annotations --jq '.[].message'

# Did the same jobs start promptly on earlier runs, and did the workflow file change since?
gh run list --repo ricky0601/ai-system-flow --workflow test.yml --limit 5
git log --oneline -3 -- .github/workflows/test.yml

# GitHub Actions status and open incidents (this shortage does not show up there)
curl -s https://www.githubstatus.com/api/v2/incidents/unresolved.json
```

The repository is public, so hosted-runner minutes and spending limits do not apply. A personal
account may run 5 macOS jobs at once; this workflow uses 2, but other runs in the account's
repositories share the limit, so check them too. Hitting that limit shows a different message
("All GitHub-hosted runners … are busy"), not the capacity notice.

## Cause

Confirmed: GitHub-hosted macOS arm64 runners have been short of capacity since November 2026.
`macos-latest` runs on arm64. The capacity notice on our jobs says so, and GitHub's reply in
[actions/runner-images#15291](https://github.com/actions/runner-images/issues/15291) describes
it:

- 2026-11-12: an arm64 machine is assigned but never comes online, so the job is re-queued and
  cancelled after 15 minutes. It is on the hosting side, not the image.
- 2026-11-20: a capacity issue with macOS hosted runners, seen on arm64 `macos-15` and
  `macos-26` and occasionally on `macos-15-intel`. Re-running does not reliably help. No ETA.

githubstatus.com does not report it; it has no status per runner label.

## Fix

macOS was taken out of the `test` matrix (PR #7). `npm test` on a Mac covers it meanwhile, and
a scan test now covers a project path behind a symlink on every platform, which was the only
behaviour macOS CI checked that Linux and Windows did not.

For a run that still has macOS jobs (one created before PR #7, or after macOS is restored),
cancel the run, then re-run only the jobs that did not finish. Jobs that already passed keep
their results. A re-run may need several attempts.

```sh
gh run cancel <run-id> --repo ricky0601/ai-system-flow
gh run rerun <run-id> --repo ricky0601/ai-system-flow --failed
```

Re-running a run uses the workflow as it was when the run was created. To get the matrix without
macOS on an older pull request, push to its branch or update it from `main`.

## Prevention

Restore `macos-latest` to the matrix in `.github/workflows/test.yml` and the CI note in
`AGENTS.md` (Cross-platform) once GitHub reports the shortage fixed in
actions/runner-images#15291, or once other projects report macOS jobs starting promptly again.
Watch the first few runs after restoring it.

Options considered and not taken (PR #7):

- A `workflow_run` workflow that re-runs jobs no runner took: each retry still waits 15 minutes,
  it needs a write token in a public repository, and it can only be verified after merging.
- `macos-15-intel`: also affected occasionally, and retired in 2027.
- One Node version on macOS: both jobs get stuck at the same time, so the wait is the same.
- A self-hosted Mac runner: pull requests from forks would run on a personal machine.

## Record

PR #5, run 48184746618, 2026-12-08 (UTC):

- 23:14:40: run created. Ubuntu, Windows, and `windows-codex` passed by 23:15:28.
- Both macOS jobs stayed `queued` with no runner for over 11 minutes.
- Ruled out:
  - The workflow file was last changed in `f8a733c` and was not touched by the PR.
  - The same `pull_request` workflow ran on PR #1 at 05:34 and 05:35; both times the macOS jobs
    started within a second and passed.
  - Four `main` pushes between 05:37 and 06:24 also passed on macOS.
  - The repository is public, and no other run in the account was queued or in progress.
  - githubstatus.com reported Actions as operational with no open incident.
- Cancel and re-run (attempt 2): the macOS jobs started at 23:27:42 and passed in 12–18 seconds.

PR #5, run 48192793609, 2026-12-09 (UTC):

- 00:05:27: run created. Ubuntu, Windows, and `windows-codex` passed.
- Both macOS jobs stayed `queued` (`runner_id` 0, no steps) until cancelled by hand at 00:17:32,
  12 minutes 5 seconds later.
- Both jobs of this run, and both macOS jobs of attempt 1 of run 48184746618, carry the capacity
  notice quoted under Symptom. That notice confirmed the cause.
- Same checks as before: workflow unchanged, no other run in the account, no open incident.
  PR #6's run at 23:36 in between had started its macOS jobs within 3 seconds.
- Other projects reported the same on the same days, for example
  [horarium#32](https://github.com/horarium/horarium/issues/32) (every `macos-latest` job
  queued from 18:07 UTC on 2026-12-08) and
  [tamp#176](https://github.com/tamp-build/tamp/issues/176) (five jobs cancelled unassigned on
  2026-12-08, macOS removed from required checks).
- Decision: macOS left CI in PR #7, to be restored once the runners are reliable.
