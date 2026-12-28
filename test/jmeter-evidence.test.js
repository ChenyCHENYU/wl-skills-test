import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runJmeter, parseJtlResults } from '../lib/executors.js';
import { createInstallPlan, applyInstallPlan } from '../lib/cli/install-state.js';
import { PKG } from '../lib/cli/context.js';
import { observe, taskOptions, readTestStatus } from '../lib/observed-execution.js';
import { discoverDimensionResults, generateReport } from '../lib/report-generator.js';
import { perfCompare } from '../lib/perf-compare.js';
import { runGate } from '../lib/gate.js';

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wl-jmeter-evidence-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'plan.jmx'), '<jmeterTestPlan/>');
  const bin = path.join(root, 'jmeter');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('Apache JMeter 5.6.3 fixture'); process.exit(0); }
fs.writeFileSync(process.env.WL_JMETER_FIXTURE_ARGS, JSON.stringify(args));
fs.writeFileSync(args[args.indexOf('-l')+1], 'timeStamp,elapsed,label,success\\n1700000000000,300,fixture,true\\n1700000000100,300,fixture,true\\n');
`, { mode: 0o755 });
  return { root, bin, plan: path.join(root, 'plan.jmx'), argsFile: path.join(root, 'args.json') };
}
test('current metrics must be valid before comparing, gating, creating or updating a baseline', async t => {
  const {root} = fixture(t);
  const currentPath = path.join(root, 'current.json'), baselinePath = path.join(root, 'baseline.json');
  const initial = {samples: 100, p50: 10000, p95: 10000, p99: 10000, errorRate: 0};
  fs.writeFileSync(baselinePath, JSON.stringify(initial));
  const baselineStorePath = path.join(root, 'new.json');
  for (const delta of [{p95:undefined}, {p99:-1}, {errorRate:undefined}, {samples:0}, {failed:1}, {timedOut:true}]) {
    fs.writeFileSync(currentPath, JSON.stringify({...initial,...delta}));
    assert.ok((await perfCompare({currentPath, autoBaseline:true, baselineStorePath})).error);
    assert.equal(fs.existsSync(baselineStorePath), false);
    assert.equal((await runGate({perfCurrent:currentPath, perfBaseline:baselinePath})).pass, false);
    assert.ok((await perfCompare({currentPath,autoBaseline:true,baselineStorePath:baselinePath,updateBaseline:true})).error);
    assert.deepEqual(JSON.parse(fs.readFileSync(baselinePath)), initial);
  }
  fs.writeFileSync(currentPath, JSON.stringify({...initial,p99:11501,errorRate:1.001}));
  assert.deepEqual((await perfCompare({currentPath,baselinePath})).worst,['p99','errorRate']);
  for (const threshold of [NaN,-1,Infinity]) assert.ok((await perfCompare({currentPath,baselinePath,threshold})).error);
});
test('指定基线不可回退，当前样本和同一文件的别名都不能自证无劣化', async t => {
  const {root} = fixture(t);
  const currentPath = path.join(root,'current.json');
  const store = path.join(root,'perf-baseline.json');
  const alias = path.join(root,'link.json');
  const input = JSON.stringify({samples:100,p50:12,p95:75,p99:80,errorRate:0});
  fs.writeFileSync(currentPath,input);
  fs.writeFileSync(store,input);
  fs.linkSync(currentPath,alias);
  const options = {currentPath,autoBaseline:true,baselineStorePath:store};
  assert.ok((await perfCompare({...options,baselinePath:path.join(root,'missing.json')})).error);
  assert.ok((await perfCompare({...options,baselinePath:store,baselineStorePath:alias,updateBaseline:true})).error);
  assert.equal(fs.readFileSync(currentPath,'utf8'),input);
  for (const baseline of [currentPath,alias]) {
    assert.equal((await runGate({perfCurrent:currentPath,perfBaseline:baseline})).pass,false);
  }
  assert.equal((await perfCompare(options)).regressed,false,'两次独立采样允许指标完全相同');
});

test('JMeter receipt checks raw samples, source dimension and execution completeness', {skip:process.platform==='win32'}, async t => {
  const {root, bin, plan, argsFile} = fixture(t), previous = process.env.WL_JMETER_FIXTURE_ARGS;
  process.env.WL_JMETER_FIXTURE_ARGS = argsFile;
  t.after(() => previous === undefined ? delete process.env.WL_JMETER_FIXTURE_ARGS : process.env.WL_JMETER_FIXTURE_ARGS = previous);
  applyInstallPlan(createInstallPlan(root, {filesDir:path.join(pkg,'files'), version:PKG.version}));
  const opts = {root, runId:'samples'}, exec = () => runJmeter({cwd:root,jmxPath:plan,jmeterPath:bin});
  const result = await observe('run-jmeter', opts, [plan], exec);
  const status = () => readTestStatus(taskOptions(opts));
  const report = () => generateReport({projectRoot:root, jmeter:result.correlatedResultFile, strictCorrelation:true});
  assert.equal(status().stale,false);
  assert.equal(report().validationStatus,'passed');
  assert.ok(generateReport({projectRoot:root,audit:{...result,summary:result},strictCorrelation:true}).error);
  fs.appendFileSync(result.jtlPath, '1700000000101,250,fixture,false\n');
  assert.equal(status().stale,true);
  assert.equal(report().validationStatus,'partial');
  assert.match(report().report,/JTL/);
  fs.unlinkSync(result.jtlPath);
  assert.equal(status().stale,true);
  fs.writeFileSync(path.join(path.dirname(result.correlatedResultFile),'api-result.json'),'{');
  assert.ok(discoverDimensionResults(path.join(root,'test-reports'),opts).error);
  fs.appendFileSync(bin,'process.exitCode=1;');
  const aborted = await exec();
  assert.equal(aborted.samples,2);
  assert.equal(aborted.pass,false);
  assert.ok(aborted.error);
});
test('JTL duplicate columns, truncated rows and contradictory counts never pass', async t => {
  const file=path.join(fixture(t).root,'bad.jtl');
  for (const csv of ['elapsed,success,success\n1,true,false','elapsed,success,label\n2,true']) {
    fs.writeFileSync(file,csv);
    assert.equal((await parseJtlResults(file)).pass,false);
  }
  assert.equal(generateReport({jmeter:{samples:2,failed:2,p99:20,errorRate:0}}).domainPass,false);
  assert.equal(generateReport({jmeter:{samples:201,failed:2,p99:20,errorRate:1}}).domainPass,true);
});
test('JTL empty/header-only/invalid elapsed cannot become green statistics', async (t) => {
  const { root } = fixture(t), file = path.join(root, 'result.jtl');
  for (const csv of ['', 'timeStamp,elapsed,label,success\n', 'timeStamp,elapsed,label,success\n1700000000000,bad,fixture,true\n', 'timeStamp,elapsed,label,success\n1700000000000,300,fixture,true\n1700000000100,bad,fixture,true\n']) {
    fs.writeFileSync(file, csv); const result = await parseJtlResults(file);
    assert.equal(result.pass, false); assert.ok(result.error);
  }
});
test('JMeter retains JMX threads unless explicitly overridden; invalid override is zero spawn/write', { skip: process.platform === 'win32' }, async (t) => {
  const { root, bin, plan, argsFile } = fixture(t), previous = process.env.WL_JMETER_FIXTURE_ARGS;
  process.env.WL_JMETER_FIXTURE_ARGS = argsFile;
  t.after(() => previous === undefined ? delete process.env.WL_JMETER_FIXTURE_ARGS : process.env.WL_JMETER_FIXTURE_ARGS = previous);
  const result = await runJmeter({ jmxPath: plan, jmeterPath: bin, resultDir: path.join(root, 'results') });
  assert.equal(result.samples, 2); assert.equal(result.threadSource, 'jmx-plan'); assert.equal(result.projectSlaVerified, false);
  assert.equal(JSON.parse(fs.readFileSync(argsFile)).some((arg) => arg.startsWith('-Jthreads=')), false);
  const explicit = await runJmeter({ jmxPath: plan, jmeterPath: bin, threads: 7, resultDir: path.join(root, 'explicit') });
  assert.equal(explicit.threadSource, 'explicit-override'); assert.ok(JSON.parse(fs.readFileSync(argsFile)).includes('-Jthreads=7'));
  const before = fs.readFileSync(argsFile);
  for (const threads of [true, 0, -1, '7', 1.2]) assert.ok((await runJmeter({ jmxPath: plan, jmeterPath: bin, threads, resultDir: path.join(root, 'invalid') })).error);
  assert.deepEqual(fs.readFileSync(argsFile), before); assert.equal(fs.existsSync(path.join(root, 'invalid')), false);
});
test('overlapping JMeter runs keep their own samples and retain earlier artifacts', { skip: process.platform === 'win32' }, async (t) => {
  const { root, bin } = fixture(t);
  const paths = [path.join(root, 'slow.jmx'), path.join(root, 'fast.jmx')];
  for (const file of paths) fs.writeFileSync(file, '<jmeterTestPlan/>');
  const ready = path.join(root, 'slow-written');
  const fastDone = path.join(root, 'fast-written');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('Apache JMeter 5.6.3'); process.exit(0); }
const slow = args[args.indexOf('-t')+1].endsWith('slow.jmx');
const ready = ${JSON.stringify(ready)}, fastDone = ${JSON.stringify(fastDone)};
function sample() {
  fs.writeFileSync(args[args.indexOf('-l')+1], 'timeStamp,elapsed,label,success\\n1700000000000,' + (slow ? '900,slow,false' : '20,fast,true') + '\\n');
}
function after(file, done) {
  let ticks = 0;
  const timer = setInterval(() => {
    if (fs.existsSync(file)) { clearInterval(timer); done(); }
    else if (++ticks > 400) process.exit(2);
  }, 5);
}
if (slow) { sample(); fs.writeFileSync(ready, ''); after(fastDone, () => {}); }
else after(ready, () => { sample(); fs.writeFileSync(fastDone, ''); });
`);
  const resultDir = path.join(root, 'results');
  fs.mkdirSync(resultDir);
  const prior = path.join(resultDir, 'result.jtl');
  fs.writeFileSync(prior, 'retain old evidence');
  const [slow, fast] = await Promise.all(paths.map(jmxPath => runJmeter({ jmxPath, resultDir, jmeterPath: bin })));
  assert.equal(slow.pass, false);
  assert.equal(slow.p99, 900);
  assert.equal(fast.pass, true);
  assert.equal(fast.p99, 20);
  assert.notEqual(slow.jtlPath, fast.jtlPath);
  assert.notEqual(slow.reportPath, fast.reportPath);
  for (const result of [slow, fast]) assert.equal(result.jtlSha256, createHash('sha256').update(fs.readFileSync(result.jtlPath)).digest('hex'));
  assert.equal(fs.readFileSync(prior, 'utf8'), 'retain old evidence');
});
test('CLI performance regression is preserved in the same runId receipt and report', { skip: process.platform === 'win32' }, (t) => {
  const { root, argsFile } = fixture(t); applyInstallPlan(createInstallPlan(root, { filesDir: path.join(pkg, 'files'), version: PKG.version }));
  const reports = path.join(root, 'test-reports'); fs.mkdirSync(reports);
  fs.writeFileSync(path.join(reports, 'perf-baseline.json'), JSON.stringify({ samples: 2, p50: 100, p95: 100, p99: 100, errorRate: 0, throughput: 5 }));
  const cli = (args) => spawnSync(process.execPath, [path.join(pkg, 'bin/wl-skills-test.js'), ...args], { cwd: root, env: { ...process.env, PATH: root + path.delimiter + process.env.PATH, WL_JMETER_FIXTURE_ARGS: argsFile }, encoding: 'utf8', timeout: 30000 });
  const run = cli(['run-jmeter', '--jmx', 'plan.jmx', '--baseline-compare', '--run-id', 'perf-regression']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  const report = JSON.parse(fs.readFileSync(path.join(reports, 'perf-result.json')));
  assert.equal(report.summary.pass, false); assert.equal(report.summary.baselineComparison.regressed, true);
  const status = JSON.parse(cli(['status', '--run-id', 'perf-regression', '--json']).stdout);
  assert.ok(status.tools.some((tool) => tool.checks?.some((c) => c.id === 'performance-baseline' && c.status === 'failed')), JSON.stringify(status));
  assert.equal(status.tools.find(tool => tool.tool === 'run-jmeter').summary.jtlSha256, report.summary.jtlSha256);
  const before = fs.readFileSync(argsFile);
  assert.equal(cli(['run-jmeter', '--jmx', 'plan.jmx', '--threads', '7bad']).status, 2);
  assert.deepEqual(fs.readFileSync(argsFile), before);
});
