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
