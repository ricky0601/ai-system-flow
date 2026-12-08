# macOS jobs stay queued in the test workflow

| | |
|---|---|
| Area | ci |
| First seen | 2026-12-08, PR #5, run 48184746618 |
| Status | Resolved |

## Symptom

In the `test` workflow, the Ubuntu and Windows jobs finish within a minute, while
`test (macos-latest, 20)` and `test (macos-latest, 22)` stay `queued` with no runner assigned.
Normally a macOS job starts within seconds and takes 10–20 seconds.

## Diagnosis

A queued job has not started: no runner has been assigned and the repository has not been
checked out, so nothing in the repository can cause it. Workflow errors look different: a YAML
error or an unknown `runs-on` label fails the run immediately (startup failure), and a failing
test fails the job after it starts.

Check these before suspecting the workflow:

```sh
# Job state and runner: status "queued" with an empty runner_name means no runner was assigned
gh api repos/ricky0601/ai-system-flow/actions/runs/<run-id>/jobs \
  --jq '.jobs[] | [.name, .status, .conclusion, .runner_name, .started_at] | @tsv'

# Did the same jobs start promptly on earlier runs, and did the workflow file change since?
gh run list --repo ricky0601/ai-system-flow --workflow test.yml --limit 5
git log --oneline -3 -- .github/workflows/test.yml

# GitHub Actions status and open incidents
curl -s https://www.githubstatus.com/api/v2/incidents/unresolved.json
```

The repository is public, so hosted-runner minutes and spending limits do not apply. Other runs
in the account's repositories can still take concurrent-job slots, so check them too.

## Cause

Inferred: a temporary shortage of GitHub-hosted macOS runners that was not reported on the
status page. Every cause inside the repository and the account was ruled out (see Record), and
the jobs ran normally once re-queued.

## Fix

Cancel the run, then re-run only the jobs that did not finish. Jobs that already passed keep
their results.

```sh
gh run cancel <run-id> --repo ricky0601/ai-system-flow
gh run rerun <run-id> --repo ricky0601/ai-system-flow --failed
```

## Prevention

None in the repository. If a macOS job has been queued for more than about 10 minutes, run the
checks under Diagnosis, then cancel and re-run.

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
