import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, realpathSync, existsSync, readFileSync } from 'node:fs';
import { playwrightInputs } from './playwright-evidence.js';
import { jmeterSamplesFresh } from './performance-evidence.js';
import protocol from './task-observability.cjs';
import { PKG, PKG_ROOT } from './cli/context.js';
import { auditFileKind } from './test-audit.js';

// Identical version labels can have different validators (local candidates).
// Reuse the shared package-bound snapshots, including newly added modules.
const executorInputs = ['lib', 'bin', 'mcp', 'package.json'].map(file => path.join(PKG_ROOT, file));
const projectConfig = ['package.json', '.wl-skills/config.json', 'wl-test.config.json'];

export function taskOptions(opts = {}, targets = []) {
  const inputRoot = path.resolve(opts.root || process.cwd());
  const projectRoot = realpathSync(inputRoot);
  return {
    projectRoot, packageName: PKG.name, packageVersion: PKG.version, storageDir: '.wl-skills/state/test/runs',
    recordFresh(record, options) {
      if (!jmeterSamplesFresh(record, options)) return false;
      if (record.tool === 'run-api' && !record.configSnapshot?.targets.includes('.env') && existsSync(path.join(projectRoot, '.env'))) {
        options.evidenceDiagnostics?.push({ code: 'api-environment-added', message: '项目新增了 .env，请重新核对目标档案。' });
        return false;
      }
      return true;
    },
    runId: opts['run-id'] || opts.runId || undefined,
    ruleFiles: [...executorInputs],
    configFiles: projectConfig.filter(relative => existsSync(path.join(projectRoot, relative))),
    targets: targets.filter(p => typeof p === 'string' && p).map(p => {
      const file = path.resolve(inputRoot, p);
      const rel = path.relative(inputRoot, file);
      // macOS /var and /tmp may be aliases of paths below /private.
      if (rel.startsWith('..' + path.sep) && existsSync(file)) {
        const canonical = path.join(realpathSync(path.dirname(file)), path.basename(file));
        if (!path.relative(projectRoot, canonical).startsWith('..' + path.sep)) return canonical;
      }
      return path.resolve(projectRoot, rel);
    }),
    scopeFileRelevant(relative, plan) {
      if (plan.targets.some(target => path.resolve(projectRoot, target) === path.resolve(projectRoot, relative))) return true;
      if (!plan.decision?.requiredChecks?.some(check => ['test-code-audit', 'changed-behavior-tests'].includes(check))) return true;
      try { return auditFileKind(relative, readFileSync(path.join(projectRoot, relative), 'utf8')) !== null; }
      catch { return true; } // Unreadable candidates remain a visible gap.
    },
  };
}
// CLI status, MCP receipts and reports must use the same project-scope decision.
export function readTestStatus(options) {
  const status = protocol.readStatus(options);
  // The shared snapshot covers edits and removals. A new config did not
  // exist in that snapshot, so check active plans against today's inputs too.
  const plans = new Map(status.records.filter(record => record.kind === 'task-decision').map(record => [record.eventId, record]));
  const additions = new Set();
  for (const step of status.taskSteps) {
    const previous = plans.get(step.planEventId)?.configSnapshot?.targets;
    if (!previous) continue;
    const missing = options.configFiles.filter(file => projectConfig.includes(file) && !previous.includes(file));
    if (!missing.length) continue;
    for (const file of missing) additions.add(file);
    step.planStale = true;
    step.validationStatus = 'stale';
  }
  if (additions.size) {
    Object.assign(status, { planStale: true, stale: true, validationStatus: 'stale' });
    protocol.attachNotice(status, options);
    status.notice.summary += '\n新增了项目配置 ' + [...additions].join('、') + '，请用相同任务重新执行 task 和校验。';
  }
  status.taskValidationStatus = status.decision ? status.validationStatus : 'unverified';
  if (!status.decision && status.records.length) {
    status.standalone = true;
    status.toolValidationStatus = status.validationStatus;
    if (status.currentScope?.status !== 'applicable' && status.validationStatus === 'passed') {
      status.validationStatus = 'unverified';
      protocol.attachNotice(status, options);
    }
    status.notice.summary += "\n仅有独立工具回执，未建立适用的项目任务，不能认定项目任务已通过。";
  }
  return status;
}
export function domainResultHash(value) {
  const raw = { ...value };
  for (const key of ['runId', 'provenance', 'execution', 'correlatedResultFile', 'resultFile']) delete raw[key];
  return createHash('sha256').update(JSON.stringify(raw)).digest('hex');
}
const state = pass => pass === true ? 'passed' : pass === false ? 'failed' : 'unverified';
function apiChecks(result) {
  const s = result.summary || {};
  const checks = (result.results || []).map(r => ({ id: `api:${r.id || r.name}`, status: r.status === 'error' ? 'failed' : r.status === 'warn' ? 'unverified' : r.status, reason: r.reason }));
  let pass = s.pass;
  if (typeof pass !== 'boolean') pass = (s.failed || 0) + (s.errors || 0) === 0 && (s.passed || 0) > 0;
  if (result.readOnly && s.detailPending) {
    pass = undefined;
    checks.push({ id: 'api-query-assertions', status: 'unverified', reason: s.decision });
  } else if (checks.some(c => c.status === 'pass' || c.status === 'fail')) {
    checks.push(result.readOnly
      ? { id: 'api-query-assertions', status: state(pass), reason: '仅核对查询响应，写入、更新、删除与清理未执行。' }
      : { id: 'api-assertions', status: state(pass) });
  }
  return { pass, checks };
}

function browserChecks(result) {
  const pass = result.pass, checks = [];
  if ((result.passed || 0) + (result.failed || 0) > 0) checks.push({ id: 'changed-behavior-tests', status: result.failed > 0 ? 'failed' : state(pass), reason: `passed=${result.passed || 0}, failed=${result.failed || 0}` });
  if (result.skipped > 0) checks.push({ id: 'playwright-skipped', status: 'skipped', reason: `${result.skipped} 个相关用例未执行。` });
  if (result.flaky > 0) checks.push({ id: 'playwright-flaky', status: 'unverified', reason: `${result.flaky} 个不稳定用例。` });
  return { pass, checks };
}

function loadChecks(result) {
  const pass = result.pass, checks = [];
  if (result.samples > 0) checks.push({ id: 'performance-samples', status: state(pass), reason: `samples=${result.samples}, errorRate=${result.errorRate}` });
  else checks.push({ id: 'performance-samples', status: 'unverified', reason: '没有实际采样，不证明压测或SLA通过' });
  if (result.baselineComparison) {
    const comparison = result.baselineComparison;
    if (comparison.baselineCreated) checks.push({ id: 'performance-baseline-created', status: 'passed', reason: '首次建立基线，尚未比较。' });
    else checks.push({ id: 'performance-baseline', status: comparison.error || comparison.regressed ? 'failed' : 'passed', reason: comparison.error || comparison.summary?.verdict });
  }
  return { pass, checks };
}

function gateChecks(tool, result) {
  const pass = result.pass;
  const checks = (result.checks || []).map(c => ({ id: c.id || c.name, status: state(c.pass), reason: c.detail }));
  if (checks.length && tool === 'gate') checks.push({ id: 'quality-gate', status: state(pass) });
  if (checks.length && tool === 'e2e-check') checks.push({ id: 'e2e-integrity', status: state(pass) });
  return { checks, pass };
}

function observedChecks(tool, result) {
  let checks = [], pass;
  if (tool === 'smoke-select') {
    if (result.smokeCount > 0) {
      pass = true;
      checks.push({ id: 'smoke-cases-selected', status: 'passed', reason: `选取 ${result.smokeCount} 个冒烟用例，尚未执行。` });
    }
  } else if (tool === 'sit-verify') {
    pass = result.passed;
    checks = (result.checks || []).map((c) => ({ id: `sit:${c.id}`, status: c.status === 'passed' ? 'passed' : 'failed', reason: c.detail }));
    checks.push({ id: 'sit-delivery-checks', status: state(pass), reason: '仅校验交付记录、范围与hash引用，不声称本命令观察业务行为或客户签收。' });
  } else if (tool === 'audit') {
    checks = [...(result.executedChecks || [])];
    pass = result.pass;
    if (checks.length) checks.push({ id: 'test-code-audit', status: state(pass), reason: `已执行适用 T 规则，${result.bySeverity?.warning || 0} 项警告。业务测试结果需另行验证。` });
  } else if (tool === 'run-api') {
    return apiChecks(result);
  } else if (tool === 'run-playwright') {
    return browserChecks(result);
  } else if (tool === 'perf-compare') {
    if (!result.baselineCreated && result.metrics?.length && typeof result.regressed === 'boolean') {
      pass = !result.regressed;
      checks.push({ id: 'performance-baseline', status: state(pass), reason: result.summary.verdict });
    }
  } else if (tool === 'run-jmeter') {
    return loadChecks(result);
  } else return gateChecks(tool, result);
  return { checks, pass };
}

function receiptMetadata(tool, result, pass, checks) {
  const metadata = {};
  if (tool === 'audit' && result.bySeverity) metadata.bySeverity = result.bySeverity;
  metadata.pass = typeof pass === 'boolean' ? pass : null;
  metadata.checks = checks.length;
  if (result.readOnly) metadata.readOnly = true;
  if (tool === 'run-jmeter' && result.jtlSha256) {
    metadata.jtlPath = result.jtlPath;
    metadata.jtlSha256 = result.jtlSha256;
  }
  return metadata;
}

export function executionSummary(tool, result = {}) {
  if (tool === 'fix' && result.staticCheck) {
    return { exitCode: result.error ? 1 : 0, validationStatus: 'unverified', checks: [],
      errorCode: result.errorCode, summary: { written: result.written, staticRecheck: result.staticCheck.pass,
        failures: result.staticCheck.failures.length, businessTestsExecuted: false } };
  }
  if (result.error || result.inputErrors?.length) return { exitCode: 1, validationStatus: 'unverified', checks: [], errorCode: result.errorCode || 'INVALID_OR_UNAVAILABLE_INPUT', summary: { error: result.error || '输入无效' } };
  if (tool.startsWith('generate-') && result.generation) {
    const { check, complete, files } = result.generation;
    return { exitCode: 0, validationStatus: complete ? 'passed' : 'unverified', artifacts: files,
      checks: [{ id: check, status: complete ? 'passed' : 'unverified',
        reason: complete ? `已生成并记录 ${files.length} 个文件的哈希，尚未执行测试。` : '没有生成有效产物。' }],
      summary: { generated: files.length, businessTestsExecuted: false } };
  }
  const { checks, pass } = observedChecks(tool, result);
  // The checker can complete successfully while its assertions fail.
  if (result.profileSourceChanged === true) checks.push({ id: 'api-profile-freshness', status: 'unverified', reason: '本地档案或凭据来源在运行期间变化；本次请求继续使用启动时档案，重连后再验证' });
  return { exitCode: 0, validationStatus: checks.length ? state(pass) : 'unverified', checks,
    summary: receiptMetadata(tool, result, pass, checks) };
}

function executionOptions(opts, targets, tool) {
  const options = taskOptions(opts, targets);
  options.runId ||= process.env.WL_TASK_RUN_ID;
  if (options.runId) {
    const status = protocol.readStatus(options);
    if (['run-api', 'run-playwright', 'run-jmeter'].includes(tool)) {
      // Appending an audit to the same run must not silently lift an active
      // query-only or review step. Superseded plans remain history only.
      const active = new Set(status.taskSteps.map(step => step.planEventId));
      const decisions = status.records.filter(record => active.has(record.eventId)).map(record => record.decision);
      const checks = decisions.flatMap(decision => decision?.requiredChecks || []);
      if (checks.includes('review:failure-evidence') || checks.includes('review:performance-report')) {
        throw Object.assign(new Error('当前任务只复盘已有结果，未启动测试。需要复跑时，请确认范围并使用新的任务号。'), { code: 'REVIEW_ONLY' });
      }
      if (decisions.some(decision => decision?.action?.executionBlocked)) {
        throw Object.assign(new Error('本轮任务已明确不执行测试。请另行确认测试范围后再启动新任务。'), { code: 'EXECUTION_BLOCKED' });
      }
      if (tool === 'run-api' && checks.includes('api-query-assertions')) options.queryOnly = true;
    }
    if (tool === 'run-playwright' && status.decision) {
      options.requireSpecEvidence = true;
      options.configFiles.push(...playwrightInputs(options.projectRoot, protocol.captureSnapshot(options)));
    }
    const required = status.decision?.requiredFiles || [];
    options.ruleFiles = [...(options.ruleFiles || []), ...required];
  }
  if (tool === 'run-api') {
    if (existsSync(path.join(options.projectRoot, '.env'))) options.configFiles.push('.env');
    if (typeof opts.config === 'string') {
      const file = path.relative(options.projectRoot, realpathSync(path.resolve(opts.root || process.cwd(), opts.config)));
      if (!path.isAbsolute(file) && !file.startsWith('..' + path.sep)) options.configFiles.push(file);
    }
    options.configFiles = [...new Set(options.configFiles)];
  }
  return options;
}
const reportDimensions = { 'run-api': 'api', 'run-playwright': 'playwright', 'run-jmeter': 'perf', audit: 'audit', gate: 'gate', 'e2e-check': 'e2e-check' };

function reportFile(handle, tool, opts) {
  const dimension = reportDimensions[tool];
  if (dimension) return path.resolve(opts['reports-dir'] || opts.reportsDir || path.join(handle.options.projectRoot, 'test-reports'), 'runs', handle.metadata.runId, `${dimension}-result.json`);
}

function finish(handle, tool, opts, result, reportWriter) {
  const attributes = executionSummary(tool, result);
  if (!result.error && !result.inputErrors?.length) {
    if (tool === 'audit') attributes.checkedFiles = [...new Set((result.executedChecks || []).flatMap(check => check.evidencePaths || []))];
    else if (Array.isArray(result.checkedFiles)) attributes.checkedFiles = result.checkedFiles;
  }
  attributes.summary = { ...attributes.summary, resultHash: domainResultHash(result) };
  const receipt = protocol.finishExecution(handle, attributes);
  result.runId = receipt.runId;
  result.provenance = { packageName: PKG.name, packageVersion: PKG.version, tool, runId: receipt.runId,
    sourceHash: receipt.inputSnapshot.sha256, sources: receipt.inputSnapshot.files, snapshotComplete: receipt.inputSnapshot.complete };
  result.execution = { executionStatus: receipt.executionStatus, validationStatus: receipt.validationStatus, recordPath: receipt.recordPath, receiptId: receipt.eventId };
  const file = reportFile(handle, tool, opts);
  if (file) {
    const payload = tool === 'run-jmeter' ? { runId: result.runId, provenance: result.provenance, execution: result.execution, summary: result } : result;
    const content = `${JSON.stringify(payload, null, 2)}\n`;
    try {
      if (reportWriter) reportWriter(file, content);
      else {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, content);
      }
      result.correlatedResultFile = file;
    } catch (error) {
      if (!reportWriter) throw error;
      result.error ||= "执行回执已记录，报告无法安全保存；请用同一 runId 查询实际执行结果";
      result.errorCode ||= "MCP_REPORT_WRITE_FAILED";
    }
  }
  return result;
}
export function observeSync(tool, opts, targets, fn, reportBoundary) {
  const handle = protocol.beginExecution({ ...executionOptions(opts, targets, tool), tool, readOnlyVerification: true });
  let result;
  try {
    if (reportBoundary) reportBoundary.checkOutputFile(reportFile(handle, tool, opts));
    result = fn();
  }
  catch (error) { protocol.finishExecution(handle, { exitCode: 1, validationStatus: 'unverified', errorCode: error.code || error.name }); throw error; }
  return finish(handle, tool, opts, result, reportBoundary?.writeOutputFile);
}
export async function observe(tool, opts, targets, fn, reportBoundary) {
  const options = executionOptions(opts, targets, tool);
  const readOnly = opts.readOnly ?? opts['read-only'];
  if (tool === 'run-api' && readOnly !== undefined && typeof readOnly !== 'boolean') {
    throw new Error('只读选项必须是布尔值。命令行请使用 --read-only，未发送请求。');
  }
  const handle = protocol.beginExecution({ ...options, tool, readOnlyVerification: true });
  let result;
  try {
    if (reportBoundary) reportBoundary.checkOutputFile(reportFile(handle, tool, opts));
    result = await fn({ requireSpecEvidence: handle.options.requireSpecEvidence === true,
      ...(tool === 'run-api' ? { readOnly: options.queryOnly === true || readOnly === true } : {}) });
  }
  catch (error) { protocol.finishExecution(handle, { exitCode: 1, validationStatus: 'unverified', errorCode: error.code || error.name }); throw error; }
  return finish(handle, tool, opts, result, reportBoundary?.writeOutputFile);
}

export function printExecution(result) {
  if (result?.execution) console.log(`[WL 执行=${result.execution.executionStatus} 验证=${result.execution.validationStatus}] runId=${result.runId}；回执=${result.execution.recordPath}`);
}
