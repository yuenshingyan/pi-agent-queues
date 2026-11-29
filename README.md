# Pi Agent Queues

Run up to ten independent agent queues in a single Pi-Bolt session. Each agent
owns a queue and works in a separate Git worktree. A single integration queue
checks and applies passing commits locally. A repair does not block other
agents from submitting contributions.

## Try it

Install the extension from GitHub:

```sh
pi-bolt install git:github.com/yuenshingyan/pi-agent-queues
```

To try a local clone without installing it, start Pi-Bolt from your project
with `pi-bolt -e /path/to/pi-agent-queues/extensions/queues.ts`.

Commit `.pi/agent-queues.json` on a clean task branch, not `main` or `master`.
Replace the example assignments and checks with your project's own:

```json
{
  "version": 1,
  "checks": [["npm", "test"]],
  "agents": {
    "agent-01": [{"id": "search", "instructions": "Implement keyboard navigation in the search results.", "paths": ["src/search/", "tests/search/"]}],
    "agent-02": [{"id": "export", "instructions": "Add CSV export."}]
  }
}
```

Each assignment ID is unique. `paths` is an optional allowlist for the worker's
committed changes. `hold` is an optional reason to skip an assignment. Checks
receive argument arrays, not shell strings. They must run in a fresh worktree
without modifying tracked files or creating untracked output that Git does not
ignore. Only use trusted plans: checks execute locally, and workers have the
same permissions as Pi-Bolt. Worktrees separate Git changes, not permissions.

| Command | Behavior |
| --- | --- |
| `/queue-run` | Start every eligible assignment in the committed plan. |
| `/queue-run 1` | Run at most one eligible assignment per agent. |
| `/queue-status` | Show current or last run state for all agents. |
| `/queue-status agent-01` | Show one agent's current task, state, and counts. |
| `/queue-stop` | Let active assignments finish without starting new ones. |

The coordinator checks the starting commit first. It then checks contributions
against the latest passing integration commit. On failure, the owning agent
gets the diagnostic and up to two repair attempts. Passing contributions are
fast-forwarded onto the task branch. If a chat turn is active, application
waits until the session is idle. An external checkout change stops the run.

Unapplied worktrees are preserved and reported. Completed worktrees are removed
only when Git can remove them safely. State is in memory for this session. A
fresh run reads the committed plan again; remove completed assignments or place
them on hold before restarting. No service, remote push, or automatic GitHub
merge is installed or performed.

Run `npm test` with Node.js 22 or newer. The fixture uses real Git repositories
and mock workers and checks, so it does not call a model or the network.
