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
  try {
    await git(root, 'init', '-b', 'review/fixture');
    await git(root, 'config', 'user.name', 'Fixture');
    await git(root, 'config', 'user.email', 'fixture@example.invalid');
    await mkdir(join(root, '.pi'));
    const groups = [['Outline'], ['Toast', 'NextToast', 'OverLimit'], ['Slow'], ['Broken', 'AfterBroken']];
    const agents = Object.fromEntries(Array.from({length: 10}, (_, index) => [
      `agent-${String(index + 1).padStart(2, '0')}`,
      (groups[index] ?? []).map(id => ({id, instructions: 'Implement fixture', paths: [`src/${id}.rs`]})),
    ]));
    await writeFile(join(root, '.pi/agent-queues.json'), JSON.stringify({
      version: 1, checks: [['check-fixture']], agents,
    }));
    await git(root, 'add', '.');
    await git(root, 'commit', '-m', 'fixture');

    const repair = latch(), advance = latch(), done = latch();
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
      for (const match of text.matchAll(/Preserved (?:integration )?worktree: ([^\n]+)/g)) retained.push(match[1]);
    }
    extension({
      registerCommand: (name, command) => commands.set(name, command.handler), on() {},
      sendMessage: message => report(message.content),
      async exec(cmd, args, {cwd}) {
        if (cmd === 'git') return execute(cwd, cmd, args);
        if (cmd === 'check-fixture') {
          assert.equal(checking, false, 'only one check may use the integration worktree');
          checking = true;
          try {
            const staged = (await git(cwd, 'diff', '--cached', '--name-only')).split('\n');
            if (staged.includes('src/Broken.rs')) return error('persistent failure');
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
        if (attempt > 1) diagnostics.push(args.at(-1));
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
    assert.ok(diagnostics.some(prompt => prompt.includes('Outline failure')));
    assert.match(transcript, /Broken\nNot applied: Check still fails after 2 repair attempts/);
    assert.equal(await git(root, 'ls-tree', '--name-only', 'HEAD:src'), 'AfterBroken.rs\nNextToast.rs\nOutline.rs\nSlow.rs\nToast.rs');
  } finally {
    for (const path of retained) {
      await execute(root, 'git', ['worktree', 'remove', path]);
      await rmdir(dirname(path)).catch(() => {});
    }
    await rm(root, {recursive: true, force: true});
  }
});
