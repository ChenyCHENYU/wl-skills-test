import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const repo = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(repo, 'bin/wl-skills-test.js');
const version = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-invoke-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ devDependencies: { '@agile-team/wl-skills-test': version } }));
  const run = args => spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', timeout: 30000 });
  assert.equal(run(['init']).status, 0);
  fs.mkdirSync(path.join(root, 'tests'));
  fs.writeFileSync(path.join(root, 'tests/sample.test.js'), 'import { test, expect } from "@playwright/test";\ntest("example", async ({ page }) => { await expect(page.locator("main")).toBeVisible(); });\n');
  const request = input => {
    const file = path.join(os.tmpdir(), `wl-invoke-request-${process.pid}-${Math.random()}.json`);
    fs.writeFileSync(file, JSON.stringify({ projectRoot: root, ...input }));
    try { const result = run(['protocol', 'request', '--input-file', file]); return { ...result, envelope: JSON.parse(result.stdout) }; }
    finally { fs.unlinkSync(file); }
  };
  return { root, run, request };
}
test('single test package: structured audit reuses native receipts; rejected parameters write nothing', t => {
  const { root, request } = fixture(t);
  const planned = request({ operation: 'task', task: '检查测试代码规范', targets: ['tests/sample.test.js'], runId: 'invoke-audit' });
  assert.equal(planned.envelope.result.integration.ready, true);
  const targets = planned.envelope.result.integration.targets;
  const directory = path.join(root, '.wl-skills/state/test/runs/invoke-audit');
  const snapshot = () => JSON.stringify(fs.readdirSync(directory).sort().map(name => [name, fs.readFileSync(path.join(directory, name), 'utf8')]));
  const before = snapshot();
  const rejected = request({ operation: 'execute', runId: 'invoke-audit', executorId: 'audit', parameters: { targets, invented: true } });
  assert.equal(rejected.envelope.ok, false);
  assert.equal(rejected.envelope.error.code, 'invalid-executor-input');
  assert.equal(snapshot(), before);
  const result = request({ operation: 'execute', runId: 'invoke-audit', executorId: 'audit', parameters: { targets } });
  assert.equal(result.envelope.ok, true, JSON.stringify(result.envelope.error));
  assert.equal(result.envelope.result.execution.exitCode, 0, result.envelope.result.execution.stdout);
  const reports = result.envelope.result.execution.reportsDirectory;
  t.after(() => fs.rmSync(reports, { recursive: true, force: true }));
  assert.ok(!reports.startsWith(root + path.sep));
  assert.equal(result.envelope.result.integration.executionStatus, 'completed');
  assert.equal(result.envelope.result.integration.validationStatus, 'partial', 'audit 不替代计划要求的真实行为测试');
  const status = request({ operation: 'status', runId: 'invoke-audit' });
  assert.deepEqual(result.envelope.result.integration, status.envelope.result.integration);
});

test('public task → execute → status accepts equivalent relative and absolute targets without broadening scope', t => {
  const { root, request } = fixture(t);
  const relative = 'tests/sample.test.js';
  const absolute = path.join(root, relative);
  for (const [index, plannedTarget, executedTarget] of [
    [0, relative, relative], [1, relative, absolute],
    [2, absolute, relative], [3, absolute, absolute],
  ]) {
    const runId = `target-spelling-${index}`;
    const planned = request({ operation: 'task', task: '检查测试代码规范', targets: [plannedTarget], runId });
    assert.equal(planned.envelope.result.integration.ready, true);
    const executed = request({ operation: 'execute', runId, executorId: 'audit', parameters: { targets: [executedTarget] } });
    assert.equal(executed.envelope.ok, true, JSON.stringify(executed.envelope.error));
    assert.equal(executed.envelope.result.integration.executionStatus, 'completed');
    const reports = executed.envelope.result.execution.reportsDirectory;
    t.after(() => fs.rmSync(reports, { recursive: true, force: true }));
    const status = request({ operation: 'status', runId });
    assert.deepEqual(executed.envelope.result.integration, status.envelope.result.integration);
    assert.deepEqual(status.envelope.result.integration.targets, [fs.realpathSync(absolute)]);
  }
  const runId = 'target-boundary';
  request({ operation: 'task', task: '检查测试代码规范', targets: [relative], runId });
  const directory = path.join(root, '.wl-skills/state/test/runs', runId);
  const snapshot = () => JSON.stringify(fs.readdirSync(directory).sort().map(name => [name, fs.readFileSync(path.join(directory, name), 'utf8')]));
  const before = snapshot();
  for (const target of ['tests', '../outside.test.js', path.join(path.dirname(root), 'outside.test.js')]) {
    const rejected = request({ operation: 'execute', runId, executorId: 'audit', parameters: { targets: [target] } });
    assert.equal(rejected.envelope.ok, false);
    assert.equal(rejected.envelope.error.code, 'target-mismatch');
    assert.equal(snapshot(), before, 'rejected ranges must not execute or append receipts');
  }
  for (const target of ['', '   ', null, 42]) {
    const rejected = request({ operation: 'execute', runId, executorId: 'audit', parameters: { targets: [target] } });
    assert.equal(rejected.envelope.ok, false);
    assert.equal(rejected.envelope.error.code, 'invalid-executor-input');
    assert.equal(snapshot(), before);
  }
});

test('whole-project dot targets reach audit with honest applicable-file coverage and preserve missing tests', t => {
  const { root, request } = fixture(t);
  fs.writeFileSync(path.join(root, 'README.md'), '# 普通项目介绍\n');
  const planned = request({ operation: 'task', task: '检查测试代码规范', targets: ['.'], runId: 'whole-project' });
  assert.equal(planned.envelope.result.integration.ready, true);
  const executed = request({ operation: 'execute', runId: 'whole-project', executorId: 'audit', parameters: { targets: ['.'] } });
  assert.equal(executed.envelope.ok, true, JSON.stringify(executed.envelope.error));
  t.after(() => fs.rmSync(executed.envelope.result.execution.reportsDirectory, { recursive: true, force: true }));
  assert.equal(executed.envelope.result.integration.stale, false);
  assert.deepEqual(executed.envelope.result.scopeGaps, []);
  assert.deepEqual(executed.envelope.result.tools.at(-1).checkedFiles.map(file => file.path), ['tests/sample.test.js']);
  fs.writeFileSync(path.join(root, 'tests/missed.test.js'), 'import {test,expect} from "@playwright/test"; test("missed",()=>expect(true).toBe(true));\n');
  const changed = request({ operation: 'status', runId: 'whole-project' });
  assert.equal(changed.envelope.result.integration.stale, true);
  assert.ok(changed.envelope.result.scopeGaps.some(gap => gap.path === 'tests/missed.test.js'));
});
