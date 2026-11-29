import { mkdtemp, rmdir, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const PLAN = ".pi/agent-queues.json";
const WORKER_LIMIT = 10;
const REPAIR_LIMIT = 2;

type Assignment = { id: string; instructions: string; hold?: string; paths?: string[] };
type Plan = { agents: Record<string, Assignment[]>; checks: string[][] };
type Task = Assignment & { agent: string };
type Worker = { task: Task; path: string; tip?: string; reason?: string };
type Lane = { current?: string; phase: string; remaining: number; applied: number; setAside: number };
type Run = { stop: boolean; abort: AbortController; lanes: Map<string, Lane>; job?: Promise<void> };

const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const short = (sha: string) => sha.slice(0, 8);
const failure = (error: unknown) => error instanceof Error ? error.message : String(error);

function parsePlan(text: string): Plan {
  const plan = JSON.parse(text);
  const agents = plan?.agents;
  const checks = plan?.checks;
  if (plan?.version !== 1 || !agents || typeof agents !== "object" || Array.isArray(agents) ||
      Object.keys(agents).length < 1 || Object.keys(agents).length > WORKER_LIMIT ||
      !Array.isArray(checks) || !checks.length || checks.some((check) => !Array.isArray(check) ||
        !check[0] || check.some((arg) => typeof arg !== "string" || arg.includes("\0")))) {
    throw new Error("Expected version 1, one to ten agent queues, and nonempty check commands.");
  }
  const ids = new Set<string>();
  for (const [agent, queue] of Object.entries(agents)) {
    if (!identifier.test(agent) || !Array.isArray(queue)) throw new Error(`Invalid agent queue: ${agent}.`);
    for (const item of queue) {
      if (typeof item?.id !== "string" || !identifier.test(item.id) || ids.has(item.id) ||
          typeof item.instructions !== "string" || !item.instructions.trim() ||
          (item.hold !== undefined && (typeof item.hold !== "string" || !item.hold.trim())) ||
          (item.paths !== undefined && (!Array.isArray(item.paths) || !item.paths.length ||
            item.paths.some((path: unknown) => typeof path !== "string" || !path ||
              path.startsWith("/") || path.includes("\\") || path.includes("\0") ||
              path.split("/").some((part) => part === ".." || part === "."))))) {
        throw new Error(`Invalid or duplicate assignment in ${agent}: ${item?.id}.`);
      }
      ids.add(item.id);
    }
  }
  return { agents, checks };
}

function prompt(task: Task): string {
  return [
    `Your queue ID is ${task.agent}. Work only on assignment ${task.id}.`,
    task.instructions,
    "Read the project instructions. Work only in your assigned worktree.",
    ...(task.paths ? [`Change only these files or directories: ${task.paths.join(", ")}.`] : []),
    "Do not change the queue plan, create more workers, push, or merge.",
    "Commit substantive work locally. If blocked, report why without creating a placeholder commit.",
    "The coordinator runs the shared checks. Do not start a background service.",
  ].join("\n");
}

export default function (pi: ExtensionAPI) {
  let active: Run | undefined;
  let last: Run | undefined;

  async function exec(cwd: string, command: string, args: string[], timeout = 15_000, signal?: AbortSignal) {
    return pi.exec(command, args, { cwd, timeout, signal, maxBuffer: 2 * 1024 * 1024 });
  }

  async function checked(cwd: string, command: string, args: string[], timeout?: number, signal?: AbortSignal) {
    const result = await exec(cwd, command, args, timeout, signal);
    if (result.code !== 0) {
      const detail = (result.stderr.trim() || result.stdout.trim()).slice(-1500);
      throw new Error(`${command} ${args[0] ?? ""} failed${detail ? `: ${detail}` : "."}`);
    }
    return result.stdout;
  }

  const git = async (cwd: string, ...args: string[]) => (await checked(cwd, "git", args)).trim();

  async function checkCheckout(root: string, branch: string, head: string) {
    if (await git(root, "branch", "--show-current") !== branch || await git(root, "rev-parse", "HEAD") !== head ||
        await git(root, "status", "--porcelain")) {
      throw new Error("The current branch or checkout changed. The batch was not applied.");
    }
  }

  async function runWorker(worker: Worker, base: string, ctx: ExtensionContext, signal: AbortSignal, repair?: string) {
    const previousTip = worker.tip;
    worker.tip = undefined;
    worker.reason = undefined;
    try {
      const result = await exec(worker.path, "pi-bolt", [
        "-p", "--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates",
        ...(ctx.model ? ["--provider", ctx.model.provider, "--model", ctx.model.id] : []),
        "--thinking", "medium", "--tools", "read,bash,edit,write,grep,find",
        prompt(worker.task) + (repair ? `\n\nRepair the following check failure in your existing implementation. Keep your original scope. Commit the repair. Do not merge the integration checkpoint into your worktree.\n${repair}` : ""),
      ], 20 * 60_000, signal);
      const tip = await git(worker.path, "rev-parse", "HEAD");
      if (result.code !== 0) throw new Error(`worker exited with code ${result.code}`);
      if (tip === base || tip === previousTip) throw new Error(result.stdout.trim().slice(-350) || "no new implementation commit");
      if (await git(worker.path, "status", "--porcelain")) throw new Error("worker left uncommitted files");
      await git(worker.path, "merge-base", "--is-ancestor", base, tip);
      await git(worker.path, "diff", "--check", base, tip);
      const files = (await checked(worker.path, "git", ["diff", "--no-renames", "--name-only", "-z", base, tip])).split("\0").filter(Boolean);
      if (!files.length) throw new Error("No files changed.");
      for (const file of files) {
        if (file === PLAN || (worker.task.paths && !worker.task.paths.some((path) =>
          file === path || file.startsWith(path.replace(/\/$/, "") + "/")))) {
          throw new Error(`Worker changed a file outside the assignment: ${file}`);
        }
      }
      worker.tip = tip;
    } catch (error) {
      worker.reason = failure(error);
    }
  }

  async function verify(path: string, checks: string[][], signal: AbortSignal) {
    signal.throwIfAborted();
    await git(path, "diff", "--cached", "--check");
    for (const [command, ...args] of checks) await checked(path, command, args, 8 * 60_000, signal);
  }

  async function stage(path: string, worker: Worker, tip: string, checks: string[][], signal: AbortSignal) {
    signal.throwIfAborted();
    const merge = await exec(path, "git", ["merge", "--no-ff", "--no-commit", tip]);
    if ((await exec(path, "git", ["rev-parse", "--verify", "MERGE_HEAD"])).code !== 0) {
      if ((await exec(path, "git", ["merge-base", "--is-ancestor", tip, "HEAD"])).code === 0) {
        return { reason: "The contribution is already in the integration history." };
      }
      throw new Error(`Could not stage ${worker.task.id}: ${merge.stderr.trim()}`);
    }
    try {
      if (merge.code !== 0) throw new Error(`Integration conflict: ${await git(path, "diff", "--name-only", "--diff-filter=U")}`);
      await verify(path, checks, signal);
      signal.throwIfAborted();
    } catch (error) {
      await git(path, "merge", "--abort");
      signal.throwIfAborted();
      return { reason: failure(error) };
    }
    await git(path, "commit", "-m", `chore: integrate ${worker.task.id}`);
    return { tip: await git(path, "rev-parse", "HEAD") };
  }

  function report(ctx: ExtensionContext, text: string) {
    if (ctx.hasUI) pi.sendMessage({ customType: "agent-queues-report", content: text, display: true }, { triggerTurn: false });
    else ctx.ui.notify(text);
  }

  async function runQueues(root: string, branch: string, start: string, plan: Plan,
    limit: number | undefined, run: Run, ctx: ExtensionContext) {
    const disk = await statfs(tmpdir());
    if (disk.bavail * disk.bsize < 1024 ** 3) throw new Error("Less than 1 GiB of temporary storage is free.");
    const dir = await mkdtemp(join(tmpdir(), "pi-agent-queues-"));
    const integration = join(dir, "integration");
    const signal = run.abort.signal;
    let head = start;
    let tail: Promise<unknown> = Promise.resolve();
    let fatal: Error | undefined;
    let hasIntegration = false;
    let running = run.lanes.size;

    function stopRun(error: unknown) {
      if (!signal.aborted) {
        fatal = error instanceof Error ? error : new Error(String(error));
        run.abort.abort(fatal);
      }
    }

    function integrate(worker: Worker, tip: string, attempt: number) {
      const next = tail.then(async () => {
        signal.throwIfAborted();
        await checkCheckout(root, branch, head);
        const checkpoint = head;
        ctx.ui.setStatus("queue-run", `Checking ${worker.task.agent} / ${worker.task.id} (${attempt + 1}/${REPAIR_LIMIT + 1}); ${running} queues active`);
        const lane = run.lanes.get(worker.task.agent)!;
        lane.phase = "checking";
        const result = await stage(integration, worker, tip, plan.checks, signal);
        if (!result.tip) return { checkpoint, reason: result.reason };
        await git(integration, "diff", "--check", checkpoint, result.tip);
        if (await git(integration, "status", "--porcelain")) throw new Error("Integration checks changed the checkout.");
        // The integration commit is already checked. Keep it while the user is chatting.
        while (!ctx.isIdle() || ctx.hasPendingMessages()) {
          lane.phase = "waiting for idle session";
          ctx.ui.setStatus("queue-run", `${worker.task.agent} / ${worker.task.id}: ${lane.phase}`);
          await delay(500, undefined, { signal });
        }
        await checkCheckout(root, branch, checkpoint);
        signal.throwIfAborted();
        await git(root, "merge", "--ff-only", result.tip);
        head = result.tip;
        return { tip: head };
      });
      // Release the integration queue before a lane starts a repair.
      tail = next.catch(stopRun);
      return next;
    }

    async function runAssignment(task: Task, base: string, lane: Lane) {
      const path = join(dir, `${task.agent}-${task.id}`);
      await git(root, "worktree", "add", "--detach", path, base);
      const worker: Worker = { task, path };
      let applied = false;
      let summary = "Interrupted.";
      try {
        lane.phase = "working";
        await runWorker(worker, base, ctx, signal);
        for (let attempt = 0; worker.tip && attempt <= REPAIR_LIMIT; attempt++) {
          signal.throwIfAborted();
          lane.phase = "waiting for checks";
          const result = await integrate(worker, worker.tip, attempt);
          if (result.tip) {
            applied = true;
            summary = `Applied ${short(result.tip)}. Configured checks passed.`;
            return;
          }
          worker.reason = result.reason;
          if (attempt === REPAIR_LIMIT) {
            worker.reason = `Check still fails after ${REPAIR_LIMIT} repair attempts: ${result.reason}`;
            break;
          }
          lane.phase = `repairing (${attempt + 1}/${REPAIR_LIMIT})`;
          await runWorker(worker, base, ctx, signal, `Integration checkpoint: ${result.checkpoint}\n${result.reason}`);
          if (!worker.tip) worker.reason = `${result.reason}\nRepair stopped: ${worker.reason}`;
        }
        summary = `Not applied: ${worker.reason ?? "no eligible commit"}`;
      } finally {
        if (applied) lane.applied++;
        else lane.setAside++;
        // A normal removal refuses dirty worktrees. Never discard an unapplied commit.
        const canRemove = applied || await git(path, "rev-parse", "HEAD").catch(() => "") === base;
        const removed = canRemove && (await exec(root, "git", ["worktree", "remove", path])).code === 0;
        report(ctx, `${task.agent} / ${task.id}\n${summary}${removed ? "" : `\nPreserved worktree: ${path}`}`);
      }
    }

    try {
      await git(root, "worktree", "add", "--detach", integration, start);
      hasIntegration = true;
      ctx.ui.setStatus("queue-run", "Checking the starting integration commit");
      // A broken base is not a worker failure. Reuse this target for all later checks.
      await verify(integration, plan.checks, signal);
      await checkCheckout(integration, "", start);
      await Promise.all(Object.entries(plan.agents).map(async ([agent, queue]) => {
        const lane = run.lanes.get(agent)!;
        try {
          let dispatched = 0;
          for (const assigned of queue) {
            if (run.stop || signal.aborted || (limit !== undefined && dispatched >= limit)) break;
            if (assigned.hold) continue;
            lane.remaining--;
            lane.current = assigned.id;
            dispatched++;
            await runAssignment({ ...assigned, agent }, head, lane);
            lane.current = undefined;
            lane.phase = "ready";
          }
        } catch (error) {
          stopRun(error);
        } finally {
          lane.phase = signal.aborted || run.stop ? "stopped" : lane.remaining ? "limit reached" : "finished";
          running--;
          ctx.ui.setStatus("queue-run", `Agent Queues: ${running} queues active`);
        }
      }));
      if (fatal) throw fatal;
    } finally {
      if (hasIntegration) {
        const isApplied = await git(integration, "rev-parse", "HEAD").catch(() => "") === head;
        if (!isApplied || (await exec(root, "git", ["worktree", "remove", integration])).code !== 0) {
          report(ctx, `Preserved integration worktree: ${integration}`);
        }
      }
      await rmdir(dir).catch(() => {});
    }
  }

  async function loop(ctx: ExtensionContext, limit: number | undefined, run: Run) {
    try {
      const root = await git(ctx.cwd, "rev-parse", "--show-toplevel");
      const branch = await git(root, "branch", "--show-current");
      if (!branch || branch === "main" || branch === "master") throw new Error("Switch to a task branch first.");
      const head = await git(root, "rev-parse", "HEAD");
      await checkCheckout(root, branch, head);
      const plan = parsePlan(await git(root, "show", `${head}:${PLAN}`));
      for (const [id, assignments] of Object.entries(plan.agents)) {
        run.lanes.set(id, { phase: "waiting for base checks", remaining: assignments.filter((item) => !item.hold).length, applied: 0, setAside: 0 });
      }
      const held = Object.values(plan.agents).flat().filter((entry) => entry.hold);
      if (held.length) report(ctx, `Not dispatched: ${held.map((entry) => `${entry.id}: ${entry.hold}`).join("; ")}`);
      await runQueues(root, branch, head, plan, limit, run, ctx);
    } catch (error) {
      for (const lane of run.lanes.values()) {
        if (lane.phase === "waiting for base checks") lane.phase = "not started";
      }
      ctx.ui.notify(`Queue run stopped: ${failure(error)}`, "warning");
    } finally {
      last = run;
      active = undefined;
      ctx.ui.setStatus("queue-run", undefined);
    }
  }

  pi.registerCommand("queue-run", {
    description: "Run the committed agent queues locally (optional limit per agent)",
    handler: async (args, ctx) => {
      if (active || !ctx.isIdle() || ctx.hasPendingMessages()) {
        ctx.ui.notify("Wait for the current run to finish.", "warning");
        return;
      }
      const count = args.trim();
      if (count && (!/^\d+$/.test(count) || Number(count) < 1 || Number(count) > 30)) {
        ctx.ui.notify("Usage: /queue-run [1-30]", "warning");
        return;
      }
      const run: Run = { stop: false, abort: new AbortController(), lanes: new Map() };
      active = run;
      run.job = loop(ctx, count ? Number(count) : undefined, run);
    },
  });

  pi.registerCommand("queue-stop", {
    description: "Finish active assignments without dispatching more work",
    handler: async (_args, ctx) => {
      if (active) active.stop = true;
      ctx.ui.notify(active ? "Active assignments may finish. No new assignments will start." : "No queues are running.");
    },
  });

  pi.registerCommand("queue-status", {
    description: "Show current or last run status (optional agent ID)",
    handler: async (args, ctx) => {
      const run = active ?? last;
      if (!run) { ctx.ui.notify("No queue run in this session."); return; }
      const query = args.trim();
      if (query && !run.lanes.has(query)) { ctx.ui.notify(`Unknown agent: ${query}`, "warning"); return; }
      const rows = [...run.lanes].filter(([id]) => !query || query === id).map(([id, lane]) =>
        `- ${id}: ${lane.phase}${lane.current ? ` / ${lane.current}` : ""} · ${lane.remaining} queued · ${lane.applied} applied · ${lane.setAside} set aside`);
      report(ctx, `${active ? "Current run" : "Last run"}${run.stop ? " (stopping)" : ""}\n${rows.join("\n") || "Reading the queue plan."}`);
    },
  });

  pi.on("session_shutdown", async () => {
    const run = active;
    if (!run) return;
    run.stop = true;
    run.abort.abort();
    await run.job;
  });
}
