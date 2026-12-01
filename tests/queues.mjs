import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rm, rmdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {test} from 'node:test';

import extension from '../extensions/queues.ts';

const execute = (cwd, cmd, args) => new Promise(resolve => {
  execFile(cmd, args, {cwd}, (error, stdout, stderr) => resolve({code: error?.code ?? 0, stdout, stderr}));
});

async function git(cwd, ...args) {
  const result = await execute(cwd, 'git', args);
  assert.equal(result.code, 0, result.stderr);
  return result.stdout.trim();
}

function latch() {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  return {wait, release};
}

test('agents advance independently while one integration queue checks their commits', {timeout: 20_000}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'queue-test-'));
  const retained = [];
  const logs = new Set();
  const collectLogs = text => {
    for (const match of text.matchAll(/^Check log: ([^\n]+)/gm)) logs.add(match[1]);
  };
  try {
    await git(root, 'init', '-b', 'review/fixture');
    await git(root, 'config', 'user.name', 'Fixture');
    await git(root, 'config', 'user.email', 'fixture@example.invalid');
    await mkdir(join(root, '.pi/agent-queues'), {recursive: true});
    const groups = [['Outline'], ['Toast', 'NextToast', 'OverLimit'], ['Slow'], ['Broken', 'AfterBroken'], ['Blocked', 'CrossQueue']];
    const agents = Object.fromEntries(Array.from({length: 10}, (_, index) => [
      `agent-${String(index + 1).padStart(2, '0')}`,
      (groups[index] ?? []).map(id => ({id, instructions: 'Implement fixture', paths: [`src/${id}.rs`]})),
    ]));
    agents['agent-06'].push({id: 'Held', instructions: 'Do not dispatch', hold: 'Needs approval'});
    agents['agent-07'].push({id: 'SharedA', instructions: 'Edit the shared file', paths: ['shared/']});
    agents['agent-08'].push({id: 'SharedB', instructions: 'Edit the shared file', paths: ['shared/data']});
    for (const [agent, tasks] of Object.entries(agents)) {
      await writeFile(join(root, `.pi/agent-queues/${agent}.json`), JSON.stringify(tasks));
    }
    const outcomes = async agent => JSON.parse(await readFile(join(root, `.pi/agent-queues/${agent}.json`), 'utf8'));
    await writeFile(join(root, '.pi/agent-queues.json'), JSON.stringify({
      version: 2, checks: [['check-fixture']], agents: Object.keys(agents),
      prepare: [['prepare-fixture']], generated: ['derived.txt'],
    }));
    await git(root, 'add', '.');
    await git(root, 'commit', '-m', 'fixture');

    const repair = latch(), advance = latch();
    let done = latch();
    const commands = new Map(), attempts = {}, reports = [], diagnostics = [];
    let checking = false;
    let fastBase;
    let idle = true;
    let sawIdleWait = false;
    let polledStatus = false;
    const ok = {code: 0, stdout: '', stderr: ''};
    const error = stderr => ({code: 1, stdout: '', stderr});
    function report(text) {
      reports.push(text);
      collectLogs(text);
      for (const match of text.matchAll(/Preserved (?:integration )?worktree: ([^\n]+)/g)) retained.push(match[1]);
    }
    extension({
      registerCommand: (name, command) => commands.set(name, command.handler), on() {},
      sendMessage: message => report(message.content),
      async exec(cmd, args, {cwd}) {
        if (cmd === 'git') return execute(cwd, cmd, args);
        if (cmd === 'prepare-fixture') {
          const files = await git(cwd, 'ls-files', 'src', 'shared');
          await writeFile(join(cwd, 'derived.txt'), `${files}\n`);
          return ok;
        }
        if (cmd === 'check-fixture') {
          assert.equal(checking, false, 'only one check may use the integration worktree');
          checking = true;
          try {
            const staged = (await git(cwd, 'diff', '--cached', '--name-only')).split('\n');
            if (staged.includes('src/Broken.rs')) return {
              code: 101,
              stdout: `full output header\n${'earlier output\n'.repeat(200)}assertion failed: expected 42\n`,
              stderr: 'test command failed\n',
            };
            if (staged.includes('src/Outline.rs') && await readFile(join(cwd, 'src/Outline.rs'), 'utf8') === 'bad\n') {
              return error('Outline failure');
            }
            if (staged.includes('src/Toast.rs')) idle = false;
            return ok;
          } finally { checking = false; }
        }
        if (cmd !== 'pi-bolt') return ok;
        const component = basename(cwd).slice(9);
        const attempt = attempts[component] = (attempts[component] ?? 0) + 1;
        if (attempt > 1) {
          diagnostics.push(args.at(-1));
          collectLogs(args.at(-1));
        }
        if (component === 'Blocked') return {...ok, stdout: 'BLOCKED: Requires an approved API change.\n'};
        if (component.startsWith('Shared')) {
          const file = join(cwd, 'shared/data');
          const existing = await readFile(file, 'utf8').catch(error => {
            if (error.code === 'ENOENT') return '';
            throw error;
          });
          await mkdir(dirname(file), {recursive: true});
          await writeFile(file, existing + `${component}\n`);
          await git(cwd, 'add', 'shared/data');
          await git(cwd, 'commit', '-m', component);
          return ok;
        }
        if (component === 'CrossQueue') {
          await writeFile(join(cwd, '.pi/agent-queues/agent-01.json'), '[]\n');
          await git(cwd, 'add', '.pi/agent-queues/agent-01.json');
          await git(cwd, 'commit', '-m', 'edit another queue');
          return ok;
        }
        if (component === 'Slow') await advance.wait;
        if (component === 'Toast') await repair.wait;
        if (component === 'Outline' && attempt === 2) {
          repair.release();
          await advance.wait;
        }
        if (component === 'NextToast') {
          await commands.get('queue-status')('agent-01', ctx);
          polledStatus = reports.at(-1).includes('agent-01: repairing (1/2) / Outline') && !reports.at(-1).includes('agent-02');
          fastBase = await git(cwd, 'ls-tree', '--name-only', 'HEAD:src');
          advance.release();
        }
        await mkdir(join(cwd, 'src'), {recursive: true});
        await writeFile(join(cwd, 'src', `${component}.rs`), component === 'Outline' && attempt === 1 ? 'bad\n' : `attempt ${attempt}\n`);
        await git(cwd, 'add', '.');
        await git(cwd, 'commit', '-m', component);
        return ok;
      },
    });
    const ctx = {cwd: root, hasUI: true, isIdle: () => idle, hasPendingMessages: () => false, ui: {
      setStatus(_key, value) {
        if (value === undefined) done.release();
        if (value?.includes('waiting for idle session')) {
          sawIdleWait = true;
          idle = true;
        }
      },
      notify: report,
    }};
    await commands.get('queue-run')('2', ctx);
    const timeout = setTimeout(() => { repair.release(); advance.release(); }, 5000);
    await done.wait;
    clearTimeout(timeout);
    const transcript = reports.join('\n');
    assert.ok(fastBase?.split('\n').includes('Toast.rs'), transcript);
    assert.doesNotMatch(fastBase, /Outline\.rs|Slow\.rs/);
    assert.ok(sawIdleWait, transcript);
    assert.ok(polledStatus, transcript);
    await commands.get('queue-status')('agent-02', ctx);
    assert.match(reports.at(-1), /Last run[\s\S]*agent-02: limit reached · 1 queued · 2 applied · 0 set aside/);
    assert.equal(attempts.Outline, 2, transcript);
    assert.equal(attempts.Broken, 3, transcript);
    assert.equal(attempts.OverLimit, undefined);
    assert.equal(attempts.SharedA, 1);
    assert.equal(attempts.SharedB, 1);
    assert.deepEqual((await readFile(join(root, 'shared/data'), 'utf8')).trim().split('\n').sort(), ['SharedA', 'SharedB']);
    assert.match(await readFile(join(root, 'derived.txt'), 'utf8'), /shared\/data[\s\S]*src\/Toast.rs/);
    assert.ok(diagnostics.some(prompt => prompt.includes('Outline failure')));
    assert.match(transcript, /Broken\nNot applied: Check still fails after 2 repair attempts/);
    assert.equal(await git(root, 'ls-tree', '--name-only', 'HEAD:src'), 'AfterBroken.rs\nNextToast.rs\nOutline.rs\nSlow.rs\nToast.rs');
    const [outline] = await outcomes('agent-01');
    assert.equal(outline.result.state, 'applied');
    await git(root, 'merge-base', '--is-ancestor', outline.result.commit, 'HEAD');
    const [broken] = await outcomes('agent-04');
    assert.equal(broken.result.state, 'failed');
    assert.ok(retained.includes(broken.result.worktree));
    assert.match(broken.result.reason, /stdout \(tail\):[\s\S]*assertion failed: expected 42[\s\S]*stderr:\ntest command failed/);
    const log = broken.result.reason.match(/^Check log: (.+)$/m)[1];
    assert.match(await readFile(log, 'utf8'), /Exit code: 101[\s\S]*--- stdout ---\nfull output header[\s\S]*--- stderr ---\ntest command failed/);
    assert.ok(diagnostics.some(prompt => prompt.includes('assertion failed: expected 42') && prompt.includes('Check log: ')));
    const [blocked, crossQueue] = await outcomes('agent-05');
    assert.deepEqual(blocked.result, {state: 'blocked', reason: 'Requires an approved API change.'});
    assert.equal(crossQueue.result.state, 'failed');
    assert.match(crossQueue.result.reason, /outside the assignment: \.pi\/agent-queues\/agent-01\.json/);
    assert.equal(await git(root, 'status', '--porcelain'), '');

    done = latch();
    await commands.get('queue-run')('', ctx);
    await done.wait;
    assert.equal(attempts.OverLimit, 1);
    assert.equal(attempts.Outline, 2);
    assert.equal(attempts.Broken, 3);
    assert.equal(attempts.Blocked, 1);
    assert.equal(attempts.CrossQueue, 1);
    assert.equal(attempts.Held, undefined);
    assert.equal((await outcomes('agent-06'))[0].hold, 'Needs approval');
    const before = await git(root, 'rev-parse', 'HEAD');
    done = latch();
    await commands.get('queue-run')('', ctx);
    await done.wait;
    assert.match(reports.at(-1), /No eligible assignments/);
    assert.equal(await git(root, 'rev-parse', 'HEAD'), before);
  } finally {
    for (const log of logs) await rm(dirname(log), {recursive: true, force: true});
    for (const path of retained) {
      await execute(root, 'git', ['worktree', 'remove', path]);
      await rmdir(dirname(path)).catch(() => {});
    }
    await rm(root, {recursive: true, force: true});
  }
});

test('two checkouts verify in parallel but a stale check cannot authorize integration', {timeout: 20_000}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'queue-parallel-test-'));
  const bothChecking = latch(), firstApplied = latch(), done = latch();
  const commands = new Map(), paths = new Set(), phases = [], reports = [];
  const checkedB = [];
  let running = 0, peak = 0;
  try {
    await git(root, 'init', '-b', 'review/fixture');
    await git(root, 'config', 'user.name', 'Fixture');
    await git(root, 'config', 'user.email', 'fixture@example.invalid');
    await mkdir(join(root, '.pi'));
    await writeFile(join(root, '.pi/agent-queues.json'), JSON.stringify({
      version: 1, checkConcurrency: 2, checks: [['check-fixture']],
      agents: {first: [{id: 'A', instructions: 'Add A', paths: ['A']}],
        second: [{id: 'B', instructions: 'Add B', paths: ['B']}]},
    }));
    await git(root, 'add', '.');
    await git(root, 'commit', '-m', 'fixture');
    const start = await git(root, 'rev-parse', 'HEAD');
    extension({
      registerCommand: (name, command) => commands.set(name, command.handler), on() {},
      sendMessage: message => {
        reports.push(message.content);
        if (message.content.startsWith('first / A\nApplied')) firstApplied.release();
      },
      async exec(cmd, args, {cwd}) {
        if (cmd === 'git') return execute(cwd, cmd, args);
        if (cmd === 'pi-bolt') {
          const id = basename(cwd).at(-1);
          await writeFile(join(cwd, id), `${id}\n`);
          await git(cwd, 'add', id);
          await git(cwd, 'commit', '-m', id);
        } else if (cmd === 'check-fixture') {
          const staged = await git(cwd, 'diff', '--cached', '--name-only');
          if (staged) {
            paths.add(cwd);
            peak = Math.max(peak, ++running);
            if (running === 2) bothChecking.release();
            if (staged === 'A') await bothChecking.wait;
            if (staged === 'B') {
              const base = await git(cwd, 'rev-parse', 'HEAD');
              checkedB.push(base);
              if (base === start) await firstApplied.wait;
              else assert.equal(await readFile(join(cwd, 'A'), 'utf8'), 'A\n');
            }
            running--;
          }
        }
        return {code: 0, stdout: '', stderr: ''};
      },
    });
    const ctx = {cwd: root, hasUI: true, isIdle: () => true, hasPendingMessages: () => false, ui: {
      setStatus(_key, value) {
        if (value === undefined) done.release();
        else phases.push(value);
      },
      notify: text => reports.push(text),
    }};
    await commands.get('queue-run')('', ctx);
    const timeout = setTimeout(() => { bothChecking.release(); firstApplied.release(); }, 8000);
    await done.wait;
    clearTimeout(timeout);
    assert.equal(peak, 2, reports.join('\n'));
    assert.equal(paths.size, 2);
    assert.deepEqual(checkedB, [start, await git(root, 'rev-parse', 'HEAD^1')]);
    assert.ok(phases.some(phase => phase.includes('rechecking after branch advanced')));
    assert.match(reports.join('\n'), /second \/ B\nApplied/);
    assert.equal(await git(root, 'show', 'HEAD:B'), 'B');
    const worktrees = await git(root, 'worktree', 'list', '--porcelain');
    assert.equal(worktrees.split('\n\n').length, 1, worktrees);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

for (const broken of [false, true]) {
  test(broken ? 'a failed batch isolates the failing contribution' : 'a passing batch is checked once and published together',
    {timeout: 20_000}, async () => {
      const root = await mkdtemp(join(tmpdir(), 'queue-batch-test-'));
      const done = latch(), bothCommits = latch();
      const commands = new Map(), checks = [], reports = [], leftovers = new Set();
      let workers = 0;
      const note = text => {
        reports.push(text);
        for (const match of text.matchAll(/^(?:Preserved worktree|Check log): (.+)$/gm)) leftovers.add(match[1]);
      };
      try {
        await git(root, 'init', '-b', 'review/fixture');
        await git(root, 'config', 'user.name', 'Fixture');
        await git(root, 'config', 'user.email', 'fixture@example.invalid');
        await mkdir(join(root, '.pi/agent-queues'), {recursive: true});
        for (const id of ['A', 'B']) {
          await writeFile(join(root, `.pi/agent-queues/${id}.json`), JSON.stringify([{id, instructions: `Add ${id}`, paths: [id]}]));
        }
        await writeFile(join(root, '.pi/agent-queues.json'), JSON.stringify({
          version: 2, checkConcurrency: 2, integrationBatchSize: 2, checks: [['check-fixture']], agents: ['A', 'B'],
        }));
        await git(root, 'add', '.');
        await git(root, 'commit', '-m', 'fixture');
        const ok = {code: 0, stdout: '', stderr: ''};
        extension({
          registerCommand: (name, command) => commands.set(name, command.handler), on() {},
          sendMessage: message => note(message.content),
          async exec(cmd, args, {cwd}) {
            if (cmd === 'git') return execute(cwd, cmd, args);
            if (cmd === 'pi-bolt') {
              if (args.at(-1).includes('Repair the following')) {
                note(args.at(-1));
                return {...ok, stdout: 'Cannot repair fixture failure.'};
              }
              const id = basename(cwd).at(-1);
              await writeFile(join(cwd, id), `${id}\n`);
              await git(cwd, 'add', id);
              await git(cwd, 'commit', '-m', id);
              if (++workers === 2) bothCommits.release();
              await bothCommits.wait;
            } else if (cmd === 'check-fixture') {
              const files = await git(cwd, 'diff', '--cached', '--name-only');
              if (files) checks.push(files.split('\n').join(','));
              if (broken && files.split('\n').includes('B')) return {code: 1, stdout: 'B failed', stderr: ''};
            }
            return ok;
          },
        });
        const ctx = {cwd: root, hasUI: true, isIdle: () => true, hasPendingMessages: () => false, ui: {
          setStatus(_key, value) { if (value === undefined) done.release(); }, notify: note,
        }};
        await commands.get('queue-run')('', ctx);
        await done.wait;
        const load = async id => JSON.parse(await git(root, 'show', `HEAD:.pi/agent-queues/${id}.json`))[0].result;
        assert.deepEqual(checks.sort(), broken ? ['A', 'A,B', 'B'] : ['A,B'], reports.join('\n'));
        const a = await load('A'), b = await load('B');
        assert.equal(a.state, 'applied');
        assert.equal(b.state, broken ? 'failed' : 'applied');
        await git(root, 'merge-base', '--is-ancestor', a.commit, 'HEAD');
        if (broken) {
          assert.match(b.reason, /B failed/);
          assert.equal(await git(root, 'ls-tree', '--name-only', 'HEAD', 'B'), '');
        } else {
          await git(root, 'merge-base', '--is-ancestor', b.commit, 'HEAD');
          assert.equal(await git(root, 'show', '-s', '--format=%P', 'HEAD').then(s => s.split(' ').length), 3);
        }
      } finally {
        for (const path of leftovers) {
          if (basename(path) === 'check.log') await rm(dirname(path), {recursive: true, force: true});
          else {
            await execute(root, 'git', ['worktree', 'remove', path]);
            await rmdir(dirname(path)).catch(() => {});
          }
        }
        await rm(root, {recursive: true, force: true});
      }
    });
}
