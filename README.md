# Pi Agent Queues

Run up to ten independent agent queues in a single Pi-Bolt session. Each agent
owns a queue and works in a separate Git worktree. Checks can run in parallel,
but one integration queue applies passing commits locally. A repair does not block other
agents from submitting contributions.

## Try it

Install the extension from GitHub:

```sh
pi-bolt install git:github.com/yuenshingyan/pi-agent-queues
```

To try a local clone without installing it, start Pi-Bolt from your project
with `pi-bolt -e /path/to/pi-agent-queues/extensions/queues.ts`.

Use `/skill:plan-agent-queues` to create or audit a plan before dispatch.
The skill checks task ownership, file overlaps, and prerequisites. The runner
reserves overlapping paths, but it does not enforce prerequisite order.

Commit `.pi/agent-queues.json` on a clean task branch, not `main` or `master`.
Replace the example assignments and checks with your project's own:

```json
{
  "version": 2,
  "checkConcurrency": 2,
  "integrationBatchSize": 2,
  "checks": [["npm", "test"]],
  "agents": ["agent-01"]
}
```

Commit one file for each agent, such as `.pi/agent-queues/agent-01.json`:

```json
[
  {
    "id": "search",
    "instructions": "Implement keyboard navigation in the search results.",
    "paths": ["src/search/", "tests/search/"]
  }
]
```

Each assignment ID is unique. `paths` is an optional allowlist for the worker's
committed changes. Version 2 reserves these paths from dispatch through
integration or failure. A directory overlaps each path under it. An assignment
without `paths` runs alone. `hold` is an optional reason to skip an assignment. Checks
receive argument arrays, not shell strings. They must run in a fresh worktree
without modifying tracked files or creating untracked output that Git does not
ignore. The optional `checkConcurrency` setting accepts an integer from 1 to 4.
The default is 1. Set it above 1 only if checks can use separate worktrees and
build outputs or safely serialize any shared resource. The bound covers all
checks, including rechecks. An optional `cleanup` list runs commands in each
integration worktree before removal. Use it to remove only disposable check output that the checks
created there. If the plan supplies `prepare` commands, list their output files
in `generated`. The coordinator runs these commands after staging a contribution
and before checking it. Workers cannot commit those output files.

Use only trusted plans. Checks and workers run with the same
permissions as Pi-Bolt. Worktrees separate Git changes, not permissions.

| Command | Behavior |
| --- | --- |
| `/queue-run` | Start every eligible assignment in the committed plan. |
| `/queue-run 1` | Run at most one eligible assignment per agent. |
| `/queue-status` | Show current or last run state for all agents. |
| `/queue-status agent-01` | Show one agent's current task, state, and counts. |
| `/queue-stop` | Let active assignments finish without starting new ones. |

The coordinator checks the starting commit first. With parallel checks, each
contribution is staged and checked against a snapshot of the latest integrated
commit. Set `integrationBatchSize` to 2–4 to check ready contributions together.
The default is 1. A passing batch lands in one integration commit. A failing
batch splits into smaller groups so unrelated contributions can still land.
Checks in a batched plan must handle a staged diff from multiple assignments.
If the branch advances before integration, the coordinator stages the group on
the new tip and checks it again. Otherwise it applies the exact commit that
passed. Failed checks report both output
streams and link to a private temporary log with the captured output. The logs
stay outside the Git checkout. On failure, the owning agent
gets the diagnostic and up to two repair attempts. Passing contributions are
fast-forwarded onto the task branch. If a chat turn is active, application
waits until the session is idle. An external checkout change stops the run.

The coordinator updates only the assigned agent's queue file. It records an
`applied` result in the same integration commit as the checked contribution.
If the agent reports a blocker or exhausts its attempts, the coordinator
commits a `blocked` or `failed` result with the reason and any saved worktree
path. Workers cannot include queue edits in their contributions. Interrupted
assignments stay eligible. To retry a recorded assignment, review the result
and commit removal of its `result` field. A new run skips assignments with a
`hold` or a `result`. An applied result means the configured checks passed. It
does not mark a project checklist entry complete.

Unapplied worktrees with changes are preserved and reported. A version 1 plan
with inline agent arrays still works but does not save results across runs.
The runner does not install a service, push, or merge on GitHub.

Run `npm test` with Node.js 22 or newer. The fixture uses real Git repositories
and mock workers and checks, so it does not call a model or the network.
