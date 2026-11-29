---
name: plan-agent-queues
description: Create, update, or audit Pi Agent Queues plans. Use when assigning work to parallel agents, resolving file ownership conflicts, or ordering tasks with shared prerequisites.
---

# Plan agent queues

## Inventory the work

1. Read the project instructions, checklist, existing plans, and relevant code.
2. Identify what exists, what needs implementation, and what needs verification.
3. Review recorded results and saved worktrees before assigning the same work again.
4. Assign each open requirement to exactly one task. Give each task one agent and a unique ID.
5. State what must change, how to check it, and which requirements can remain open after partial work.

An applied result means the runner integrated a contribution. It does not prove that every requirement passed. Keep remaining work visible. Do not clear a saved result just to repeat a task.

## Separate prerequisites from file conflicts

1. List the APIs, modules, and shared behavior each task needs.
2. Assign each missing prerequisite to its owner. Check the prerequisite list for cycles.
3. Put each dependent task on `hold` until its prerequisites are integrated and verified. Name the prerequisite in the hold reason.
4. Assign shared files to one task where practical. Otherwise, include each shared file in every task that must edit it.
5. Give each task a narrow `paths` list. Include nested directories only when the task needs them. Leave generated files to the coordinator.

Path reservations prevent concurrent edits to overlapping paths. They do not decide which task runs first. Queue order does not enforce prerequisites across agents. The runner does not release holds automatically.

## Check the plan before dispatch

- Use `.pi/agent-queues.json` for the version 2 settings and agent IDs. Use `.pi/agent-queues/<agent-id>.json` for each agent's task list.
- Check for duplicate and missing requirements. Count held tasks as assigned, not eligible.
- Check for overlapping scopes, including a directory and any file within it. Keep intentional overlaps and explain why the runner must serialize them.
- Check for missing prerequisites, cycles, and ambiguous ownership. Resolve them or record an explicit hold before dispatch.
- Preserve recorded results. If a run is active, report proposed edits and wait for it to finish before changing its checkout.
- Report how many tasks are eligible or held. List unresolved prerequisites and intentional overlaps. Do not start a run unless the user requests it.
