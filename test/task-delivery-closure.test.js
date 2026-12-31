import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { PKG, PKG_ROOT } from '../lib/cli/context.js';
import { createServer } from '../mcp/server.js';
import { readStandardResource } from '../mcp/tools/handlers.js';
import { planTask, taskStatus } from '../lib/cli/commands/tasks.js';
import { routeTask } from '../lib/task-routing.js';
import { smokeEvidence } from '../lib/gate-evidence.js';
import { generateReport } from '../lib/report-generator.js';
import { parseJtlResults } from '../lib/executors.js';
import { playwrightInputs, playwrightCoverage } from '../lib/playwright-evidence.js';

function project(t, adopted = true) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wl-test-chain-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (f, data) => {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), typeof data === 'string' ? data : JSON.stringify(data));
  };
  write('package.json', { private: true, devDependencies: adopted ? { [PKG.name]: PKG.version } : {} });
  write('contract.json', { kind: 'wl-api-contract', schemaVersion: 1, resource: { module: 'orders', entity: 'Order' },
    operations: { page: { externalPath: '/orders/list', method: 'POST' } }, models: {}, transport: { successCode: 0 } });
  write('page.json', { page: 'Orders', mode: 'LIST', dir: 'src/views/orders', apiContract: 'contract.json' });
  write('tests/order.spec.ts', `import {test,expect} from '@playwright/test';
test.beforeEach(()=>{}); test.afterEach(()=>{});
test('should list orders', async ({page})=>{await expect(page.locator('table')).toBeVisible()});`);
  const server = createServer({ projectRoot: root });
  const call = async (key, args) => (await server.callTool('wls_test_' + key, args)).structuredContent;
  const plan = (runId, task, ...files) => planTask({ root, runId, task, context: { files } });
  const status = runId => taskStatus({ root, runId });
  return { root, write, call, plan, status };
}

test('跨宿主的统一任务参数与原入口一致，报告复盘不建议再次执行', async t => {
  const { root, call } = project(t);
  for (const [input, check, tools] of [
    ['帮我看看这批测试的失败原因', 'review:failure-evidence', []],
    ['只分析上一轮API测试失败原因，不重跑', 'review:failure-evidence', []],
    ['Figure out why the API tests failed. Do not rerun.', 'review:failure-evidence', []],
    ['帮我检查测试有没有覆盖超时重试、回滚和重复消费', 'review:scenario-coverage', ['wls_test_audit']],
    ['Check if tests cover duplicate delivery and retry after timeout', 'review:scenario-coverage', ['wls_test_audit']],
    ['帮忙补个回归测试，保证消息重试不重复落库', 'test-cases-generated', ['wls_test_case_generate']],
    ['运行接口回归，只允许查询，不允许新增删除', 'api-query-assertions', ['wls_test_run_api']],
    ['Run the existing API suite without modifying any data', 'api-query-assertions', ['wls_test_run_api']],
    ['Run API tests, no writes', 'api-query-assertions', ['wls_test_run_api']],
    ['运行接口测试，不能对数据库做任何修改', 'api-query-assertions', ['wls_test_run_api']],
    ['跑接口测试，不能有任何写操作', 'api-query-assertions', ['wls_test_run_api']],
    ['请运行 API 回归，只允许查询，不要执行任何检查', 'api-query-assertions', []],
    ['帮我检查为什么接口测试失败，不要重跑，不要改动', 'review:failure-evidence', []],
    ['不要改动，只读检查测试有没有重复消费的断言', 'review:scenario-coverage', ['wls_test_audit']],
    ['Review the last API regression run', 'review:failure-evidence', []],
    ['Review failures in the Playwright report', 'review:failure-evidence', []],
    ['API regression failed, inspect the report', 'review:failure-evidence', []],
    ['帮我补回归用例覆盖空值和精度', 'test-cases-generated', ['wls_test_case_generate']],
    ['评审接口回归用例', 'review:test-case-coverage', []],
    ['帮我跑一下接口回归，别压测', 'api-assertions', ['wls_test_run_api']],
    ['Run API regression and Playwright tests', 'api-assertions', ['wls_test_run_playwright', 'wls_test_run_api']],
    ['不要执行接口测试，只审计 Playwright 脚本', 'test-code-audit', ['wls_test_audit']],
    ['解释如何执行接口回归，不调用任何工具', 'api-assertions', []],
  ]) {
    const a = await call('task', { action: 'route', task: input });
    const b = await call('task', { mode: 'route', input });
    const cli = spawnSync(process.execPath, [path.join(PKG_ROOT, 'bin/wl-skills-test.js'), 'route', '--input', input, '--json'], { cwd: root, encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr || input);
    for (const d of [a, b, JSON.parse(cli.stdout)]) {
      assert.equal(d.status, 'matched', JSON.stringify([input, d.reason, d.error]));
      assert.deepEqual(d.selectedSkills, a.selectedSkills);
      assert.deepEqual(d.suggestedTools, tools, input);
      assert.ok(d.requiredChecks.includes(check), input);
      assert.equal(d.action.businessWritesAuthorized, false);
    }
  }
  for (const args of [{mode:'route', action:'task', input:'运行接口测试'}, {mode:'task', task:'运行接口测试', input:'审计测试脚本'}]) {
    assert.equal((await call('task', args)).errorCode, 'CONFLICTING_TASK_INPUT');
  }
  assert.equal(fs.existsSync(path.join(root, '.wl-skills/state/test/runs')), false);
  const result = await call('task', {mode:'task', input:'审计 Playwright 脚本', runId:'from-bd'});
  assert.equal(result.runId, 'from-bd');
  assert.deepEqual(result.decision.suggestedTools, ['wls_test_audit']);
  assert.equal((await call('task', {mode:'status', runId:'from-bd'})).validationStatus, 'unverified');
});

test('测试代码审计完成后保留未证明的业务覆盖项', async t => {
  const { plan, call, status } = project(t);
  const runId = 'coverage-review';
  plan(runId, '帮我检查测试有没有覆盖超时重试、回滚和重复消费', 'tests/order.spec.ts');
  const result = await call('audit', { target: 'tests/order.spec.ts', runId });
  assert.equal(result.execution.executionStatus, 'completed');
  const current = status(runId);
  assert.deepEqual(current.pendingChecks, ['review:scenario-coverage']);
  assert.notEqual(current.validationStatus, 'passed');
});

test('静态检查、分析报告、实际执行与失败复盘不能互相冒充', () => {
  for (const [input, checks] of [
    ['看看这个 Playwright 脚本里的等待', ['test-code-audit']],
    ['看看 Playwright 脚本里的等待，先别运行', ['test-code-audit']],
    ['检查 JMeter 脚本', ['test-code-audit']],
    ['查一下测试脚本有没有断言', ['test-code-audit']],
    ['运行 API 和 Playwright 测试', ['changed-behavior-tests','api-assertions']],
    ['跑一遍接口回归', ['api-assertions']],
    ['排查接口测试失败', ['review:failure-evidence']],
    ['分析压测报告', ['review:performance-report']],
    ['只分析 JTL，不要跑压测', ['review:performance-report']],
    ['帮我跑下 JMeter 压测', ['performance-samples']],
    ['执行性能测试', ['performance-samples']],
    ['跑一下 JMeter 并对比基线', ['performance-samples','performance-baseline']],
    ['对比 JTL 和性能基线', ['performance-baseline']],
    ['帮我生成可运行的 JMeter 脚本', ['performance-script-generated']],
  ]) {
    const result = routeTask(input);
    assert.deepEqual(result.requiredChecks, checks, input);
    assert.equal(result.action.businessWritesAuthorized, false);
  }
});

test('新增项目配置或同版本执行器变化后旧回执不能继续通过，重做任务可恢复', async t => {
  const { call, plan, status, write } = project(t);
  const runId = 'freshness';
  const run = async () => {
    plan(runId, '审计测试脚本', 'tests/order.spec.ts');
    await call('audit', { target:'tests/order.spec.ts', runId });
    return status(runId);
  };
  const initial = await run();
  assert.equal(initial.validationStatus, 'passed');
  assert.ok(initial.tools[0].ruleSnapshot.files.some(file => file.path.endsWith('/lib/test-audit.js')));
  write('wl-test.config.json', {profiles:{}});
  assert.equal(status(runId).validationStatus, 'stale');
  assert.equal((await call('task', { action:'status', runId })).planStale, true);
  assert.equal((await run()).validationStatus, 'passed');
});

test('基线对比复用同一 runId，初建基线、零容差、错误阈值及样本变化逐项核对', async t => {
  const { root, plan, status, call, write } = project(t);
  const current = { samples:100, p50:100, p95:110, p99:121, errorRate:0 };
  write('current.json', current);
  write('base.json', { ...current, p99:120 });
  const runId = 'compare';
  const compare = (...args) => spawnSync(process.execPath,
    [path.join(PKG_ROOT,'bin/wl-skills-test.js'),'perf-compare','--current','current.json','--run-id',runId,...args],
    {cwd:root,encoding:'utf8'});
  plan(runId, '对比本次性能与基线');
  const first = compare('--auto-baseline');
  assert.equal(first.status, 0, first.stderr);
  assert.ok(status(runId).pendingChecks.includes('performance-baseline'));
  const bad = compare('--threshold', '10ms', '--baseline', 'base.json');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /阈值/);
  assert.equal(compare('--baseline', 'base.json').status, 0);
  assert.equal(status(runId).validationStatus, 'passed');
  write('base.json', { ...current, p99:119 });
  assert.equal(status(runId).validationStatus, 'stale');
  assert.equal(compare('--baseline','base.json','--threshold','0').status, 1);
  assert.equal(status(runId).validationStatus, 'failed');
  const gate = await call('gate', { perfCurrent:'current.json', perfBaseline:'base.json', perfThreshold:0, runId:'tight' });
  assert.equal(gate.pass, false, JSON.stringify(gate));
});

test('目录审计按检查结果聚合，最后一个文件失败也可见，保留完整事件供追溯', async t => {
  const { call, write, plan } = project(t);
  const runId = 'audit-size';
  const clean = "import {test,expect} from '@playwright/test';test.beforeEach(()=>{});test.afterEach(()=>{});test('should display',async({page})=>{await expect(page.locator('table')).toBeVisible()})";
  for (let i=0;i<24;i++) write('tests/order'+i+'.spec.ts', clean);
  write('tests/zz.spec.ts', "import {test} from '@playwright/test';test('should wait',async({page})=>{await page.waitForTimeout(3000)})");
  plan(runId, '审计自动化测试脚本', 'tests');
  const audit = await call('audit', {target:'tests',runId});
  const status = await call('task', {action:'status',runId});
  const full = await call('task', {action:'status',runId,detail:'full'});
  assert.equal(audit.provenance.sourceCount,26);
  assert.equal(audit.provenance.sources,undefined);
  assert.equal(status.attention.validationStatus,'failed');
  assert.equal(status.attention.step,1);
  const tool = status.tools[0];
  assert.equal(status.attention.planEventId,tool.planEventId);
  assert.ok(tool.checks.some(check=>check.status==='failed' && check.id.includes('zz.spec.ts')));
  assert.equal(tool.checks.length+tool.omittedChecks,full.tools[0].checks.length);
  assert.equal(tool.checkCounts.failed,full.tools[0].checks.filter(item=>item.status==='failed').length);
  assert.ok(Buffer.byteLength(JSON.stringify(status))<20000);
  assert.ok(full.tools[0].checkedFiles.length>=26);
});

test('审计、生成、运行按动作和目标各自匹配，普通项目不引入 SIT 交付条件', () => {
  for (const [task, checks] of [
    ['审计自动化测试脚本', ['test-code-audit']], ['审计 tests/order.spec.ts', ['test-code-audit']],
    ['编写 Playwright 脚本', ['test-script-generated']], ['执行 Playwright 测试', ['changed-behavior-tests']],
    ['执行 E2E 和接口测试', ['changed-behavior-tests','api-assertions']], ['执行接口测试', ['api-assertions']],
    ['生成测试用例，不需要 SIT', ['test-cases-generated']], ['生成 SIT 测试用例', ['sit-documents-generated']],
    ['为 RobotAdmin 生成测试用例', ['test-cases-generated']],
    ['在 SIT 环境生成测试用例', ['test-cases-generated']],
    ['在 SIT 环境生成 SIT 交付用例', ['sit-documents-generated']],
  ]) {
    const decision = routeTask(task);
    assert.deepEqual(decision.requiredChecks, checks, task);
    assert.equal(/两轮全量/.test(decision.constraints.join('')), checks[0] === 'sit-documents-generated');
  }
  assert.deepEqual(routeTask('只审计现有测试代码', {context:{files:['tests/order.spec.ts']}}).requiredChecks, ['test-code-audit']);
  for (const task of ['检查测试代码能否正常运行', '检查测试代码规范', '检查测试脚本的执行结果']) {
    const decision = routeTask(task, { context: { files: ['tests/order.spec.ts'] } });
    assert.ok(!decision.requiredChecks.includes('test-code-audit'), task);
  }
  for (const task of ['用 Jest 生成单元测试','用 pytest 验证 API','为 SpringBoot 接口编写单元测试']) {
    assert.equal(routeTask(task).status, 'gap');
  }
});

test('MCP 生成用例 → 筛选冒烟 → 回查原始证据，引用契约或产物变化使结论过期', async t => {
  const { call, plan, status, write } = project(t);
  const runId = 'cases';
  plan(runId, '生成测试用例', 'page.json');
  const args = { type: 'functional', contractPath: 'page.json', runId };
  await call('case_generate', args);
  assert.equal(status(runId).validationStatus, 'unverified');
  const saved = await call('case_generate', { ...args, output: 'cases.json' });
  assert.equal(saved.execution?.validationStatus, 'passed', JSON.stringify(saved));
  assert.equal(status(runId).validationStatus, 'passed');
  const view = await call('task', { action: 'status', runId });
  const full = await call('task', { action: 'status', runId, detail: 'full' });
  assert.ok(JSON.stringify(view).length < JSON.stringify(full).length);
  assert.ok(full.tools[0].checkedFiles.some(f => f.path === 'contract.json'));
  assert.ok(full.tools[0].artifacts.some(f => f.path === 'cases.json' && f.sha256));
  const selected = await call('smoke_select', { casePath: 'cases.json', runId: 'select' });
  assert.ok(selected.smokeCount > 0);
  assert.equal(selected.executionStatus, 'not-executed');
  const collision = await call('case_generate', { ...args, runId: 'collision', output: 'contract.json' });
  assert.equal(collision.ok, false);
  assert.match(collision.error, /重名/);
  write('contract.json', '{}');
  assert.equal(status(runId).validationStatus, 'stale');
  write('cases.json', '[]');
  assert.equal(status('select').validationStatus, 'stale');
});

test('独立工具不为排除项目背书，审计旧脚本不能使新脚本生成任务通过', async t => {
  for (const adopted of [false,true]) {
    const { plan, call, status } = project(t, adopted);
    plan('gen', '为新的退款业务生成自动化脚本', 'tests/order.spec.ts');
    const audit = await call('audit', { target: 'tests/order.spec.ts', runId: 'gen' });
    assert.equal(audit.pass, true);
    const result = status('gen');
    assert.notEqual(result.validationStatus, 'passed');
    if (adopted) assert.deepEqual(result.pendingChecks, ['test-script-generated']);
    else assert.equal(result.standalone, true);
  }
});

test('CLI 生成与 MCP 共用同一产物证据边界，未调用浏览器', t => {
  const { root, plan, status, write } = project(t);
  for (const [type, output, task] of [['cases','cases.md','生成测试用例'],['playwright','orders.spec.js','生成自动化脚本'],
    ['e2e','e2e','生成自动化脚本'],['jmeter','orders.jmx','生成性能测试脚本']]) {
    const p = plan(type, task, 'contract.json');
    const result = spawnSync(process.execPath, [path.join(PKG_ROOT, 'bin/wl-skills-test.js'), 'run-gen', '--type', type,
      '--contract', 'contract.json', '--output', output, '--run-id', type], {cwd: root, encoding:'utf8'});
    assert.equal(result.status, 0, result.stderr);
    const state = status(type);
    assert.equal(state.validationStatus, 'passed', JSON.stringify([p.decision.selectedSkills, state.pendingChecks, state.scopeGaps, result.stdout]));
    assert.equal(state.tools[0].summary.businessTestsExecuted, false);
    write(type === 'e2e' ? 'e2e/README.md' : output, 'changed');
    assert.equal(status(type).validationStatus, 'stale');
  }
});

test('MCP 标准正文、资源与路由共用项目覆盖，完整模板可按需读取', async t => {
  const { root, write, call } = project(t);
  const local = '# Project audit\n\nOnly this project has these local test conventions.';
  write('.github/standards/06-automation.md', local);
  assert.equal((await call('standards', { id:'06' })).content, local);
  assert.equal(readStandardResource('wl-test://standards/06-automation.md', root), local);
  const brief = await call('sit_templates', {}), full = await call('sit_templates', {detail:'full'});
  assert.equal(brief.templates.length, 6);
  assert.ok(full.inputSchema && JSON.stringify(brief).length < JSON.stringify(full).length / 10);
});

test('原生 Playwright 的实际用例、配置和相对依赖分开取证，跳过、假明细不会补齐覆盖', t => {
  const { root, write } = project(t);
  write('playwright.config.ts', 'export default { testDir: "./tests" }');
  write('support/user.ts', 'export const role = "reader";');
  write('tests/order.spec.ts', 'import { role } from "../support/user";');
  const files = playwrightInputs(root, { files: [{ path:'tests/order.spec.ts' }] });
  assert.deepEqual(files.map(f => path.relative(root, f).split(path.sep).join('/')).sort(), ['playwright.config.ts','support/user.ts']);
  const native = { config:{ rootDir:path.join(root,'tests') }, stats:{ expected:1,unexpected:0,skipped:0,flaky:0 },
    suites:[{ suites:[{ specs:[{ file:'order.spec.ts', tests:[{ status:'expected', results:[{ status:'passed' }] }] }] }] }] };
  assert.deepEqual(playwrightCoverage(native, root, 'tests'), [path.join(root,'tests/order.spec.ts')]);
  assert.throws(() => playwrightCoverage({...native, suites:[]}, root,'tests'));
  native.suites[0].suites[0].specs[0].tests[0].results[0].status = 'skipped';
  assert.throws(() => playwrightCoverage(native, root,'tests'));
});

test('质量门与报告拒绝矛盾明细、未决写入、无样本和超时延', async t => {
  const {root,write} = project(t);
  const summary = { total:1,passed:1,failed:0,errors:0,skipped:0,passRate:100,pass:true,assertions:{total:1,failed:0} };
  for (const [pass, unresolvedWrites] of [[false,0],[true,1]]) {
    const api = { summary:{...summary,cleanup:{created:1,cleaned:1,verified:true,pending:false,unresolvedWrites}},
      results:[{ status:'pass',assertions:[{pass}] }] };
    assert.equal(smokeEvidence(api).pass, false);
    assert.equal(generateReport({ api }).domainPass, false);
  }
  assert.equal(generateReport({jmeter:{samples:0}}).domainPass,false);
  assert.equal(generateReport({playwright:{passed:99,failed:0,flaky:1,total:100}}).domainPass,false);
  write('run.jtl','timeStamp,elapsed,label,success\n1,10000,slow,true\n');
  assert.equal((await parseJtlResults(path.join(root,'run.jtl'))).pass,false);
});

test('SIT 生成单独计证，删除已生成的工作簿会失效，不能凭产物认定交付通过', async t => {
  const {root, write, call, plan, status} = project(t);
  write('sit.json', { schemaVersion:1, project:{name:'fixture'}, schedule:{sitStart:'2026-01-01',uatStart:'2026-02-01'},
    requirements:[{id:'R1',description:'example',source:'fixture'}],
    cases:[{id:'C1',name:'example',kind:'functional',priority:'P1',module:'orders',preconditions:'ready',steps:'query',expected:'list',requirementIds:['R1']}] });
  plan('sit', '生成 SIT 测试用例', 'sit.json');
  const result = await call('sit_generate', {runId:'sit',inputFile:'sit.json', outputDir:'delivery'});
  assert.equal(result.executionStatus,'not-executed-by-generator', JSON.stringify(result));
  assert.equal(status('sit').validationStatus,'passed');
  assert.equal(status('sit').tools[0].checks[0].id, 'sit-documents-generated');
  fs.unlinkSync(path.join(root, 'delivery', 'SIT功能测试用例.xlsx'));
  assert.equal(status('sit').validationStatus, 'stale');
});

test('修复预览零写入，确认后回执保留复验问题，不能代替真实审计', async t => {
  const {root, write, call, status} = project(t);
  const target = 'tests/bad.spec.ts';
  write(target,`import {test,expect} from '@playwright/test';
test('orders', async ({page})=>{await page.waitForTimeout(500);expect(true).toBe(true);});`);
  const preview = await call('fix',{target,runId:'repair'});
  assert.ok(preview.planHash);
  assert.equal(fs.existsSync(path.join(root,'.wl-skills/state/test/runs/repair')),false);
  const result = await call('fix',{target,runId:'repair',planHash:preview.planHash,confirm:true});
  assert.equal(result.ok,false);
  assert.equal(result.staticCheck.pass,false);
  assert.equal(status('repair').tools[0].summary.staticRecheck,false);
  assert.notEqual(status('repair').validationStatus,'passed');
});

test('macOS 目录别名或同级别名可正常关联，不能借别名越出项目', async t => {
  const {root, plan, status} = project(t);
  const parent = fs.mkdtempSync(path.join(os.tmpdir(),'wl-alias-'));
  t.after(() => fs.rmSync(parent, {recursive:true,force:true}));
  const alias = path.join(parent,'project');
  fs.symlinkSync(root, alias, 'junction');
  plan('alias','生成测试用例',path.join(alias,'contract.json'));
  assert.equal(status('alias').decision.status, 'matched');
  assert.equal(status('alias').targets[0], path.join(root,'contract.json'));
  const outside = path.join(parent, 'other.json');
  fs.writeFileSync(outside, '{}');
  fs.symlinkSync(outside, path.join(root, 'other.json'));
  const result = plan('outside', '生成测试用例', path.join(alias, 'other.json'));
  assert.equal(result.scope.reason, 'target-outside-authorized-project');
  assert.equal(result.ready, false);
});

test('CLI 生成前拒绝指向其他文件的硬链接和悬空链接，保留原内容', t => {
  const { root, write } = project(t);
  write('other.md','original');
  fs.linkSync(path.join(root,'other.md'), path.join(root,'linked.md'));
  fs.symlinkSync('missing.md', path.join(root,'dangling.md'));
  for (const [file, extra] of [['linked.md', []], ['dangling.md', ['--run-id','links']]]) {
    const result = spawnSync(process.execPath, [path.join(PKG_ROOT,'bin/wl-skills-test.js'),
      'run-gen','--type','cases','--contract','contract.json','--output',file,...extra], {cwd:root,encoding:'utf8'});
    assert.notEqual(result.status, 0, file);
    assert.match(result.stderr, /链接/);
  }
  assert.equal(fs.readFileSync(path.join(root,'other.md'),'utf8'), 'original');
  assert.equal(fs.existsSync(path.join(root,'missing.md')), false);
});

test('真实钩子和普通字符串分开识别，非阻断警告保留数量、路径和建议', async t => {
  const { root, call, write, plan, status } = project(t);
  const target = 'tests/order.spec.ts', runId = 'audit-warning';
  const fixture = (setup, body = 'await expect(page.locator("table")).toBeVisible()') =>
    write(target, `import {test, expect} from '@playwright/test';
      // test.beforeEach(async () => {});
      /* test.afterAll(reset) */
      const examples = ['test.beforeAll(prepare)', 'test.afterEach(cleanup)'];
      const expression = /test.beforeEach\\(test.afterEach/;
      unrelated.beforeEach(prepare);
      test.afterAll();
      ${setup}
      test('should show beforeEach and afterEach', async ({page}) => { ${body} });`);
  fixture('');
  plan(runId, '审计测试脚本', target);
  const cli = spawnSync(process.execPath, [path.join(PKG_ROOT, 'bin/wl-skills-test.js'), 'audit', '--target', target,
    '--run-id', runId], { cwd: root, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /通过，仍有警告/);
  const mcp = await createServer({ projectRoot: root }).callTool('wls_test_audit', { target, runId });
  const compact = mcp.structuredContent;
  assert.match(mcp.content[0].text, /仍有 2 项警告.*T1.*order.spec.ts/);
  assert.doesNotMatch(mcp.content[0].text, /--dry-run/);
  assert.equal(compact.bySeverity.warning, 2);
  assert.equal(compact.pass, true);
  assert.ok(compact.topFindings.every(f => f.suggestion && f.severity === 'warning'));
  const full = await call('audit', { target, runId, detail: 'full' });
  const hooks = checks => checks.filter(c => /^T[15]:/.test(c.id));
  const receipt = status(runId).tools.at(-1);
  assert.equal(receipt.summary.bySeverity.warning, 2);
  for (const checks of [hooks(full.executedChecks), hooks(receipt.checks)]) {
    assert.equal(checks.length, 2);
    for (const c of checks) {
      assert.equal(c.status, 'passed');
      assert.match(c.reason, /warning.*不阻断/);
      assert.equal(c.severity, 'warning');
      assert.equal(c.findingCount, 1);
      assert.match(c.suggestion, /test\./);
      assert.ok(c.evidencePaths[0].endsWith('order.spec.ts'));
    }
  }
  fixture('test.describe("suite", () => { test.beforeAll(prepare); test.afterEach(async () => {}); });');
  const clean = await call('audit', { target, detail: 'full' });
  assert.equal(clean.total, 0);
  for (const c of hooks(clean.executedChecks)) {
    assert.doesNotMatch(c.reason, /缺少|警告|失败/);
    assert.equal(c.findingCount, 0);
    assert.equal(c.severity, undefined);
  }
  fixture('test.beforeEach(prepare); test.afterAll(cleanup);', 'await page.goto("/")');
  const bad = await call('audit', { target, detail: 'full' });
  assert.equal(bad.pass, false);
  const t3 = bad.executedChecks.find(c => c.id.startsWith('T3:'));
  assert.equal(t3.status, 'failed');
  assert.equal(t3.severity, 'error');
  assert.equal(t3.findingCount, 1);
  fixture('test.beforeEach(prepare); test.afterAll(cleanup); const raw = auth.substring(7);');
  const fatal = await call('audit', { target, runId: 'audit-fatal' });
  assert.equal(fatal.pass, false);
  const t23 = status('audit-fatal').tools.at(-1).checks.find(c => c.id.startsWith('T23:'));
  assert.equal(t23.status, 'failed');
  assert.equal(t23.severity, 'fatal');
  assert.equal(t23.findingCount, 1);
});

test('历史复盘只提醒原任务号，不拼接多次结果，执行器不可绕过复盘限制', async t => {
  const { root, call, write, plan } = project(t);
  const input = '我只想知道之前跑过的测试结果，不要重新执行。';
  const route = () => call('task', { mode: 'route', input });
  assert.match((await route()).question, /报告路径/);
  write('test-reports/runs/one/api-result.json', {});
  assert.deepEqual((await route()).history.candidateRunIds, ['one']);
  write('test-reports/runs/two/playwright-result.json', {});
  fs.symlinkSync(root, path.join(root, 'test-reports/runs/alias'), 'dir');
  const history = await route();
  assert.match(history.question, /历史任务号/);
  assert.deepEqual(history.history.candidateRunIds.sort(), ['one', 'two']);
  assert.deepEqual(history.suggestedTools, []);
  const { observe } = await import('../lib/observed-execution.js');
  let starts = 0;
  for (const [runId, request] of [['review', input], ['perf', '分析压测报告'], ['cases', '为订单接口生成只读回归用例，先别执行。']]) {
    plan(runId, request);
    plan(runId, '审计 Playwright 脚本');
    for (const tool of ['run-api', 'run-playwright', 'run-jmeter']) {
      await assert.rejects(observe(tool, { root, runId }, [], () => { starts++; }), /复盘|不执行测试/);
    }
  }
  assert.equal(starts, 0);
});

test('回看结果、重新执行、只生成用例和跨包核对测试覆盖互不冒充', () => {
  for (const input of ['我只想知道之前跑过的测试结果，不要重新执行。', '上次测试失败原因是什么？只查看报告',
    '上次测试跑得怎么样？', '只校验已有报告，不要发请求', '看看上次跑的接口测试结果',
    '上次测试失败，为什么？', '上次的测试报告呢？', '上次 Playwright 报告，帮我看看',
    'Review the last test results, do not rerun.', 'Show me the previous API test results', 'Review the previous API test runs without executing them']) {
    const result = routeTask(input);
    assert.deepEqual(result.selectedSkills, ['test-quality-analyzer'], input);
    assert.deepEqual(result.requiredChecks, ['review:failure-evidence'], input);
    assert.deepEqual(result.suggestedTools, []);
    assert.equal(result.action.executionBlocked, true);
  }
  assert.deepEqual(routeTask('Review performance test results only').requiredChecks, ['review:performance-report']);
  const mismatch = routeTask('上次测试失败原因是什么？只查看报告', { skill: 'smoke-test-executor' });
  assert.equal(mismatch.status, 'needs-context');
  assert.deepEqual(mismatch.suggestedTools, []);
  assert.deepEqual(routeTask('上次测试失败，重新执行接口测试').suggestedTools, ['wls_test_run_api']);
  assert.deepEqual(routeTask('运行接口回归，查看报告').suggestedTools, ['wls_test_run_api']);
  assert.deepEqual(routeTask('上次接口测试失败，本次只评审测试用例').selectedSkills, ['test-case-reviewer']);
  const coverage = routeTask('排查后端幂等性，保存按钮点两次会重复扣库存，再验证测试覆盖');
  assert.deepEqual(coverage.requiredChecks, ['test-code-audit', 'review:scenario-coverage']);
  assert.deepEqual(coverage.suggestedTools, ['wls_test_audit']);
  for (const request of ['Check backend idempotency and verify test coverage', 'Review test coverage', 'Check the existing test coverage']) {
    assert.deepEqual(routeTask(request).requiredChecks, coverage.requiredChecks, request);
  }
  const cases = routeTask('为订单接口生成只读回归用例，先别执行。');
  assert.deepEqual(cases.selectedSkills, ['test-case-generator']);
  assert.ok(cases.suggestedTools.every(tool => !tool.includes('_run_')));
});
