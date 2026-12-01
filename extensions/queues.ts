import { mkdtemp, rmdir, statfs, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const PLAN = ".pi/agent-queues.json";
const QUEUE_DIR = ".pi/agent-queues/";
const queuePath = (agent: string) => `${QUEUE_DIR}${agent}.json`;
const WORKER_LIMIT = 10;
const REPAIR_LIMIT = 2;
const CHECK_LIMIT = 4;
const BATCH_WINDOW_MS = 250;

type Outcome = { state: "applied"; commit: string } |
  { state: "blocked" | "failed"; reason: string; worktree?: string };
type Assignment = { id: string; instructions: string; hold?: string; paths?: string[]; result?: Outcome };
type Plan = { agents: Record<string, Assignment[]>; checks: string[][]; cleanup: string[][];
  prepare: string[][]; generated: string[]; persistent: boolean; checkConcurrency: number;
  integrationBatchSize: number };
type CheckSlot = { path: string; tip?: string; busy: boolean };
type Task = Assignment & { agent: string };
type Worker = { task: Task; path: string; tip?: string; reason?: string; blocked?: boolean };
type Contribution = { worker: Worker; tip: string; attempt: number };
type CheckResult = { tip?: string; reason?: string; checkpoint: string };
type Submission = Contribution & { resolve: (result: CheckResult) => void; reject: (error: unknown) => void };
type Lane = { current?: string; phase: string; remaining: number; applied: number; setAside: number };
type Run = { stop: boolean; abort: AbortController; lanes: Map<string, Lane>; job?: Promise<void> };

const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const short = (sha: string) => sha.slice(0, 8);
const failure = (error: unknown) => error instanceof Error ? error.message : String(error);

const eligible = (item: Assignment) => !item.hold && !item.result;
const namespace = (path: string) => path.replace(/\/$/, "");
const within = (file: string, path: string) => file === path || file.startsWith(`${path}/`);

function overlaps(left?: string[], right?: string[]) {
  return !left || !right || left.some((a) => right.some((b) =>
    within(namespace(a), namespace(b)) || within(namespace(b), namespace(a))));
}

function validOutcome(value: Outcome) {
  if (value?.state === "applied") return typeof value.commit === "string" && /^[a-f0-9]{40,64}$/.test(value.commit);
  return (value?.state === "blocked" || value?.state === "failed") && typeof value.reason === "string" &&
    !!value.reason.trim() && (value.worktree === undefined || typeof value.worktree === "string");
}

async function parsePlan(text: string, readQueue: (agent: string) => Promise<string>): Promise<Plan> {
  const plan = JSON.parse(text);
  const persistent = plan?.version === 2;
  let agents = plan?.agents;
  const checks = plan?.checks;
  const cleanup = plan?.cleanup ?? [];
  const prepare = plan?.prepare ?? [];
  const generated = plan?.generated ?? [];
  const checkConcurrency = plan?.checkConcurrency ?? 1;
  const integrationBatchSize = plan?.integrationBatchSize ?? 1;
  if (!Number.isInteger(integrationBatchSize) || integrationBatchSize < 1 || integrationBatchSize > CHECK_LIMIT) {
    throw new Error(`integrationBatchSize must be an integer from 1 to ${CHECK_LIMIT}.`);
  }
  if (!Number.isInteger(checkConcurrency) || checkConcurrency < 1 || checkConcurrency > CHECK_LIMIT) {
    throw new Error(`checkConcurrency must be an integer from 1 to ${CHECK_LIMIT}.`);
  }
  const validCommands = (commands: unknown): commands is string[][] => Array.isArray(commands) &&
    commands.every((command) => Array.isArray(command) && !!command[0] &&
      command.every((arg) => typeof arg === "string" && !arg.includes("\0")));
  if (persistent) {
    if (!Array.isArray(agents) || agents.length < 1 || agents.length > WORKER_LIMIT ||
        agents.some((agent) => typeof agent !== "string" || !identifier.test(agent)) ||
        new Set(agents).size !== agents.length) throw new Error("Expected one to ten unique agent IDs.");
    agents = Object.fromEntries(await Promise.all(agents.map(async (agent: string) => [agent, JSON.parse(await readQueue(agent))])));
  }
  if ((!persistent && plan?.version !== 1) || !agents || typeof agents !== "object" || Array.isArray(agents) ||
      Object.keys(agents).length < 1 || Object.keys(agents).length > WORKER_LIMIT ||
      !validCommands(checks) || !checks.length || !validCommands(cleanup) || !validCommands(prepare) ||
      !Array.isArray(generated) || Boolean(prepare.length) !== Boolean(generated.length) ||
      generated.some((path) => typeof path !== "string" || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(path) ||
        path.split("/").some((part) => [".", "..", ".git"].includes(part.toLowerCase())) || path.startsWith(".pi/"))) {
    throw new Error("Expected version 1, one to ten agent queues, and nonempty check commands.");
  }
  const ids = new Set<string>();
  for (const [agent, queue] of Object.entries(agents)) {
    if (!identifier.test(agent) || !Array.isArray(queue)) throw new Error(`Invalid agent queue: ${agent}.`);
    for (const item of queue) {
      if (typeof item?.id !== "string" || !identifier.test(item.id) || ids.has(item.id) ||
          typeof item.instructions !== "string" || !item.instructions.trim() ||
          (item.result !== undefined && (!persistent || !validOutcome(item.result))) ||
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
  return { agents, checks, cleanup, prepare, generated, persistent, checkConcurrency, integrationBatchSize };
}

function prompt(task: Task): string {
  return [
    `Your queue ID is ${task.agent}. Work only on assignment ${task.id}.`,
    task.instructions,
    "Read the project instructions. Work only in your assigned worktree.",
    ...(task.paths ? [`Change only these files or directories: ${task.paths.join(", ")}.`] : []),
    "Do not change the queue plan, create more workers, push, or merge.",
    "Commit the implementation locally. If blocked, write a final line that starts with BLOCKED: and states the blocker. Do not commit a placeholder.",
    "The coordinator runs the shared checks. Do not start a background service.",
  ].join("\n");
}

export default function (pi: ExtensionAPI) {
  let active: Run | undefined;
  let last: Run | undefined;

  async function exec(cwd: string, command: string, args: string[], timeout = 15_000, signal?: AbortSignal) {
    return pi.exec(command, args, { cwd, timeout, signal, maxBuffer: 2 * 1024 * 1024 });
  }

  async function checked(cwd: string, command: string, args: string[], timeout?: number, signal?: AbortSignal,
    saveLog = false) {
    const result = await exec(cwd, command, args, timeout, signal);
    if (result.code !== 0) {
      const output = [["stdout", result.stdout], ["stderr", result.stderr]] as const;
      const detail = output.filter(([, text]) => text.trim()).map(([stream, text]) =>
        `${stream}${text.trim().length > 1800 ? " (tail)" : ""}:\n${text.trim().slice(-1800)}`).join("\n");
      let logNote = "";
      if (saveLog) try {
        const logDir = await mkdtemp(join(tmpdir(), "pi-agent-queues-log-"));
        const log = join(logDir, "check.log");
        await writeFile(log, `Exit code: ${result.code}\n\n${output.map(([stream, text]) =>
          `--- ${stream} ---\n${text}`).join("\n")}`, { mode: 0o600 });
        logNote = `\nCheck log: ${log}`;
      } catch (error) {
        logNote = `\nCould not save the check log: ${failure(error)}`;
      }
      throw new Error(`${command} ${args[0] ?? ""} failed (exit ${result.code}).${detail ? `\n${detail}` : ""}${logNote}`);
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

  async function runWorker(worker: Worker, base: string, ctx: ExtensionContext, signal: AbortSignal,
    generated: string[], repair?: string) {
    const previousTip = worker.tip;
    worker.tip = undefined;
    worker.reason = undefined;
    worker.blocked = false;
    try {
      const result = await exec(worker.path, "pi-bolt", [
        "-p", "--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates",
        ...(ctx.model ? ["--provider", ctx.model.provider, "--model", ctx.model.id] : []),
        "--thinking", "medium", "--tools", "read,bash,edit,write,grep,find",
        prompt(worker.task) + (repair ? `\n\nRepair the following check failure in your existing implementation. Keep your original scope. Commit the repair. Do not merge the integration checkpoint into your worktree.\n${repair}` : ""),
      ], 20 * 60_000, signal);
      const tip = await git(worker.path, "rev-parse", "HEAD");
      if (result.code !== 0) throw new Error(`worker exited with code ${result.code}`);
      if (await git(worker.path, "status", "--porcelain")) throw new Error("worker left uncommitted files");
      if (tip === base || tip === previousTip) {
        const blocker = result.stdout.trim().split(/\r?\n/).at(-1)?.match(/^BLOCKED:\s*(\S.*)$/)?.[1];
        worker.blocked = !repair && !!blocker;
        throw new Error((blocker ?? result.stdout.trim()).slice(-1000) || "no new implementation commit");
      }
      await git(worker.path, "merge-base", "--is-ancestor", base, tip);
      await git(worker.path, "diff", "--check", base, tip);
      const files = (await checked(worker.path, "git", ["diff", "--no-renames", "--name-only", "-z", base, tip])).split("\0").filter(Boolean);
      if (!files.length) throw new Error("No files changed.");
      for (const file of files) {
        if (file === PLAN || file === QUEUE_DIR.slice(0, -1) || file.startsWith(QUEUE_DIR) || generated.includes(file) ||
            (worker.task.paths && !worker.task.paths.some((path) => within(file, namespace(path))))) {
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
    for (const [command, ...args] of checks) await checked(path, command, args, 8 * 60_000, signal, true);
  }

  async function record(path: string, task: Task, outcome: Outcome) {
    const file = queuePath(task.agent);
    const queue: Assignment[] = JSON.parse(await git(path, "show", `HEAD:${file}`));
    const item = queue.find((entry) => entry.id === task.id);
    if (!item || !eligible(item)) throw new Error(`Cannot record result for ${task.agent} / ${task.id}.`);
    item.result = outcome;
    await writeFile(join(path, file), JSON.stringify(queue, null, 2) + "\n");
    await git(path, "add", "--", file);
  }

  async function stage(path: string, contributions: Contribution[], plan: Plan, signal: AbortSignal) {
    signal.throwIfAborted();
    const ids = contributions.map(({ worker }) => worker.task.id).join(", ");
    const tips = contributions.map(({ tip }) => tip);
    const merge = await exec(path, "git", ["merge", "--no-ff", "--no-commit", ...tips]);
    if ((await exec(path, "git", ["rev-parse", "--verify", "MERGE_HEAD"])).code !== 0) {
      if (contributions.length > 1 && merge.code !== 0 && !(await git(path, "status", "--porcelain"))) {
        // Octopus merges can refuse a conflict without leaving a merge in progress.
        return { reason: `Could not stage batch ${ids}: ${merge.stderr.trim() || merge.stdout.trim()}` };
      }
      if (tips.length === 1 && (await exec(path, "git", ["merge-base", "--is-ancestor", tips[0], "HEAD"])).code === 0) {
        return { reason: "The contribution is already in the integration history." };
      }
      throw new Error(`Could not stage ${ids}: ${merge.stderr.trim()}`);
    }
    try {
      if (merge.code !== 0) throw new Error(`Integration conflict: ${await git(path, "diff", "--name-only", "--diff-filter=U")}`);
      if (plan.prepare.length) {
        const staged = await git(path, "write-tree");
        for (const [command, ...args] of plan.prepare) await checked(path, command, args, 60_000, signal, true);
        const altered = (await Promise.all([
          checked(path, "git", ["diff", "--name-only", "--no-renames", "-z"]),
          checked(path, "git", ["ls-files", "--others", "--exclude-standard", "-z"]),
        ])).join("").split("\0").filter(Boolean);
        if (await git(path, "write-tree") !== staged || altered.some((file) => !plan.generated.includes(file))) {
          throw new Error("Preparation changed files outside the declared generated outputs.");
        }
        if (altered.length) await git(path, "add", "--", ...new Set(altered));
      }
      const tree = await git(path, "write-tree");
      await verify(path, plan.checks, signal);
      if (await git(path, "write-tree") !== tree || await git(path, "diff", "--name-only") ||
          await git(path, "ls-files", "--others", "--exclude-standard")) {
        throw new Error("Integration checks changed the checkout.");
      }
      signal.throwIfAborted();
      if (plan.persistent) {
        for (const { worker, tip } of contributions) await record(path, worker.task, { state: "applied", commit: tip });
      }
    } catch (error) {
      await git(path, "merge", "--abort");
      signal.throwIfAborted();
      return { reason: failure(error) };
    }
    await git(path, "commit", "-m", `chore: integrate ${ids}`);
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
    const slots: CheckSlot[] = Array.from({ length: plan.checkConcurrency }, (_, index) => ({
      path: join(dir, index ? `integration-${index + 1}` : "integration"), busy: false,
    }));
    const signal = run.abort.signal;
    let head = start;
    let tail: Promise<unknown> = Promise.resolve();
    let fatal: Error | undefined;
    let running = run.lanes.size;
    const reserved = new Set<Assignment>();

    async function reserve(assignment: Assignment, lane: Lane) {
      while (!run.stop && !signal.aborted) {
        if (![...reserved].some((item) => overlaps(item.paths, assignment.paths))) {
          reserved.add(assignment);
          return true;
        }
        lane.phase = "waiting for overlapping paths";
        await delay(250, undefined, { signal });
      }
      return false;
    }

    function stopRun(error: unknown) {
      if (!signal.aborted) {
        fatal = error instanceof Error ? error : new Error(String(error));
        run.abort.abort(fatal);
      }
    }

    async function withSlot<T>(checkpoint: string, lanes: Lane[], action: (path: string) => Promise<T>): Promise<T> {
      signal.throwIfAborted();
      let slot = slots.find((candidate) => !candidate.busy);
      while (!slot) {
        for (const lane of lanes) lane.phase = "waiting for a check slot";
        await delay(100, undefined, { signal });
        slot = slots.find((candidate) => !candidate.busy);
      }
      slot.busy = true;
      try {
        if (slot.tip) {
          await checkCheckout(slot.path, "", slot.tip);
          if (slot.tip !== checkpoint) await git(slot.path, "checkout", "--detach", checkpoint);
        } else {
          await git(root, "worktree", "add", "--detach", slot.path, checkpoint);
        }
        slot.tip = checkpoint;
        signal.throwIfAborted();
        const result = await action(slot.path);
        slot.tip = await git(slot.path, "rev-parse", "HEAD");
        await checkCheckout(slot.path, "", slot.tip);
        return result;
      } catch (error) {
        stopRun(error);
        throw error;
      } finally {
        slot.busy = false;
      }
    }

    const lanesFor = (items: Contribution[]) => items.map(({ worker }) => run.lanes.get(worker.task.agent)!);
    const labelFor = (items: Contribution[]) => items.length === 1
      ? `${items[0].worker.task.agent} / ${items[0].worker.task.id}` : `${items.length} contributions`;

    function check(items: Contribution[], checkpoint: string, recheck: boolean): Promise<CheckResult> {
      const lanes = lanesFor(items);
      return withSlot(checkpoint, lanes, async (path) => {
        const phase = recheck ? "rechecking after branch advanced" : items.length > 1 ? "checking batch" : "checking";
        for (const lane of lanes) lane.phase = phase;
        const attempt = items.length === 1 ? ` (${items[0].attempt + 1}/${REPAIR_LIMIT + 1})` : "";
        ctx.ui.setStatus("queue-run", `${labelFor(items)}: ${phase}${attempt}`);
        const result = await stage(path, items, plan, signal);
        if (result.tip) await git(path, "diff", "--check", checkpoint, result.tip);
        return { ...result, checkpoint };
      });
    }

    function serialize<T>(apply: () => Promise<T>): Promise<T> {
      const next = tail.then(apply);
      tail = next.catch(stopRun);
      return next;
    }

    async function publish(tip: string, checkpoint: string, lanes: Lane[], label: string) {
      // The commit is already checked. Keep it while the user is chatting.
      while (!ctx.isIdle() || ctx.hasPendingMessages()) {
        for (const lane of lanes) lane.phase = "waiting for idle session";
        ctx.ui.setStatus("queue-run", `${label}: waiting for idle session`);
        await delay(500, undefined, { signal });
      }
      await checkCheckout(root, branch, checkpoint);
      signal.throwIfAborted();
      await git(root, "merge", "--ff-only", tip);
      head = tip;
    }

    async function applyGroup(items: Submission[], prechecked?: CheckResult): Promise<void> {
      signal.throwIfAborted();
      const checkpoint = head;
      await checkCheckout(root, branch, checkpoint);
      const result = prechecked?.checkpoint === checkpoint ? prechecked : await check(items, checkpoint, !!prechecked);
      if (result.tip) await publish(result.tip, checkpoint, lanesFor(items), labelFor(items));
      else if (items.length > 1) {
        const middle = Math.floor(items.length / 2);
        // Test each half against the same or newer checkpoint, never publish a failed batch.
        await applyGroup(items.slice(0, middle));
        await applyGroup(items.slice(middle));
        return;
      }
      for (const item of items) item.resolve(result);
    }

    async function verifyAndApply(items: Submission[]) {
      try {
        const prechecked = plan.checkConcurrency > 1 ? await check(items, head, false) : undefined;
        for (const lane of lanesFor(items)) lane.phase = "waiting for integration";
        await serialize(() => applyGroup(items, prechecked));
      } catch (error) {
        for (const item of items) item.reject(error);
      }
    }

    const pending: Submission[] = [];
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    function flush() {
      flushTimer = undefined;
      while (pending.length) {
        if (!signal.aborted && slots.every((slot) => slot.busy)) {
          flushTimer = setTimeout(flush, 100);
          return;
        }
        void verifyAndApply(pending.splice(0, plan.integrationBatchSize));
      }
    }

    function submit(worker: Worker, tip: string, attempt: number): Promise<CheckResult> {
      return new Promise((resolve, reject) => {
        const item = { worker, tip, attempt, resolve, reject };
        if (plan.integrationBatchSize === 1) {
          void verifyAndApply([item]);
          return;
        }
        run.lanes.get(worker.task.agent)!.phase = "waiting for verification batch";
        pending.push(item);
        flushTimer ??= setTimeout(flush, BATCH_WINDOW_MS);
      });
    }

    function recordFailure(worker: Worker, outcome: Outcome): Promise<void> {
      const lane = run.lanes.get(worker.task.agent)!;
      lane.phase = "waiting to record result";
      return serialize(async () => {
        signal.throwIfAborted();
        const checkpoint = head;
        await checkCheckout(root, branch, checkpoint);
        const tip = await withSlot(checkpoint, [lane], async (path) => {
          lane.phase = "recording result";
          await record(path, worker.task, outcome);
          await git(path, "diff", "--cached", "--check");
          await git(path, "commit", "-m", `chore: record ${worker.task.id} queue result`);
          return await git(path, "rev-parse", "HEAD");
        });
        await publish(tip, checkpoint, [lane], `${worker.task.agent} / ${worker.task.id}`);
      });
    }

    async function runAssignment(task: Task, base: string, lane: Lane) {
      const path = join(dir, `${task.agent}-${task.id}`);
      await git(root, "worktree", "add", "--detach", path, base);
      const worker: Worker = { task, path };
      let applied = false;
      let summary = "Interrupted.";
      try {
        lane.phase = "working";
        await runWorker(worker, base, ctx, signal, plan.generated);
        for (let attempt = 0; worker.tip && attempt <= REPAIR_LIMIT; attempt++) {
          signal.throwIfAborted();
          lane.phase = "waiting for checks";
          const result = await submit(worker, worker.tip, attempt);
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
          await runWorker(worker, base, ctx, signal, plan.generated, `Integration checkpoint: ${result.checkpoint}\n${result.reason}`);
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
        if (plan.persistent && !applied && !signal.aborted && summary.startsWith("Not applied:")) {
          await recordFailure(worker, {
            state: worker.blocked ? "blocked" : "failed",
            reason: worker.reason ?? "No eligible commit.",
            ...(!removed ? { worktree: path } : {}),
          });
        }
      }
    }

    try {
      ctx.ui.setStatus("queue-run", "Checking the starting integration commit");
      // A broken base is not a worker failure. Reuse the first slot after this check.
      await withSlot(start, [],
        (path) => verify(path, plan.checks, signal));
      await Promise.all(Object.entries(plan.agents).map(async ([agent, queue]) => {
        const lane = run.lanes.get(agent)!;
        try {
          let dispatched = 0;
          for (const assigned of queue) {
            if (run.stop || signal.aborted || (limit !== undefined && dispatched >= limit)) break;
            if (!eligible(assigned)) continue;
            lane.current = assigned.id;
            const locked = plan.persistent && await reserve(assigned, lane);
            if (plan.persistent && !locked) break;
            try {
              if (run.stop || signal.aborted) break;
              lane.remaining--;
              dispatched++;
              await runAssignment({ ...assigned, agent }, head, lane);
            } finally {
              if (locked) reserved.delete(assigned);
              lane.current = undefined;
            }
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
      for (const slot of slots) {
        if (!slot.tip) continue;
        for (const [command, ...args] of plan.cleanup) {
          try { await checked(slot.path, command, args, 60_000, undefined, true); }
          catch (error) { ctx.ui.notify(`Queue cleanup failed: ${failure(error)}`, "warning"); }
        }
        const canDiscard = !signal.aborted || (await exec(slot.path, "git", ["merge-base", "--is-ancestor", "HEAD", head])).code === 0;
        if (!canDiscard || (await exec(root, "git", ["worktree", "remove", slot.path])).code !== 0) {
          report(ctx, `Preserved integration worktree: ${slot.path}`);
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
      const plan = await parsePlan(await git(root, "show", `${head}:${PLAN}`),
        (agent) => git(root, "show", `${head}:${queuePath(agent)}`));
      for (const [id, assignments] of Object.entries(plan.agents)) {
        run.lanes.set(id, { phase: "waiting for base checks", remaining: assignments.filter(eligible).length, applied: 0, setAside: 0 });
      }
      if (![...run.lanes.values()].some((lane) => lane.remaining)) {
        for (const lane of run.lanes.values()) lane.phase = "finished";
        ctx.ui.notify("No eligible assignments. Review held assignments and recorded results in the queue plan.");
        return;
      }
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
