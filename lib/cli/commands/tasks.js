import path from 'node:path';
import { lstatSync, readdirSync } from 'node:fs';
import protocol from '../../task-observability.cjs';
import projectScope from '../../project-scope.cjs';
import { PKG } from '../context.js';
import { routeTask } from '../../task-routing.js';
import { inspectHost, inspectHostReport, inspectInstallation } from '../../host-diagnostics.js';
import { taskOptions, readTestStatus } from '../../observed-execution.js';

export function taskInput(parsed) {
  const opts = parsed.opts || {};
  const descriptions = [opts.task, opts.input, (parsed.positional || []).join(' ')].filter(value => typeof value === 'string' && value.trim());
  if (new Set(descriptions).size > 1) throw new Error('任务原话冲突，请使用 --input、--task 或一个位置参数。');
  const task = descriptions[0] || '';
  const files = Array.isArray(opts.files) ? opts.files : typeof opts.files === 'string' ? opts.files.split(',').map(p => p.trim()).filter(Boolean) : [];
  return { task, root: opts.root || process.cwd(), skill: opts.skill, context: { files, domain: opts.domain } };
}
// Directory names are hints, not proof of execution. Never load an untrusted
// report, follow a symlink or select a historical result by modification time.
function reviewHistory(root) {
  const reports = path.join(root, 'test-reports');
  const runs = path.join(reports, 'runs');
  const ids = [];
  try {
    if (lstatSync(reports, { throwIfNoEntry: false })?.isDirectory() && lstatSync(runs, { throwIfNoEntry: false })?.isDirectory()) {
      for (const entry of readdirSync(runs, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(entry.name)) continue;
        const files = readdirSync(path.join(runs, entry.name), { withFileTypes: true });
        if (files.some(file => file.isFile() && /^(?:api|playwright|perf|audit|gate|e2e-check)-result\.json$/.test(file.name))) ids.push(entry.name);
        if (ids.length === 6) break;
      }
    }
  } catch {
    return { question: '无法读取本地报告目录，请提供历史任务号或报告路径。' };
  }
  if (!ids.length) return { question: '默认目录没有历史测试报告，请提供历史任务号或报告路径。' };
  if (ids.length === 1) return { candidateRunIds: ids, hint: `请用 status --run-id ${ids[0]} 核对历史回执。目录名本身不能证明测试通过。` };
  return { candidateRunIds: ids.slice(0, 5), question: `有多次测试记录，请确认要查看的历史任务号（${ids.slice(0, 5).join('、')}${ids.length > 5 ? '…' : ''}）。` };
}

export function planTask(input, persist = true, assertProjectRoot) {
  const resolved = projectScope.resolveScope({ projectRoot: input.root || process.cwd(), packageName: PKG.name, targets: input.context?.files || [] });
  assertProjectRoot?.(resolved.projectRoot);
  input = { ...input, root: resolved.projectRoot, context: { ...input.context, files: resolved.targets } };
  if (resolved.scope.status !== 'applicable') return protocol.attachNotice(projectScope.excludedDecision(resolved.scope), taskOptions({ root: input.root }));
  const decision = routeTask(input.task, input);
  decision.scope = resolved.scope;
  if (decision.requiredChecks?.includes('review:failure-evidence')) {
    decision.history = reviewHistory(input.root);
    if (decision.history.question) decision.question = decision.history.question;
    if (decision.history.hint) decision.constraints.push(decision.history.hint);
  }
  const result = persist
    ? protocol.startTask({ ...taskOptions({ root: input.root, runId: input.runId }, (input.context?.files || []).map(p => path.resolve(input.root || process.cwd(), p))), task: input.task, decision })
    : protocol.attachNotice(decision, taskOptions({ root: input.root }));
  const current = result.decision || result;
  if (current.status !== 'matched') delete current.suggestedTools;
  return result;
}
export function cmdTask(parsed, persist = true) {
  try {
    const input = { ...taskInput(parsed), runId: parsed.opts['run-id'] };
    const result = planTask(input, persist);
    console.log(parsed.opts.json === true ? JSON.stringify(result, null, 2) : protocol.formatDecision(result));
    if (parsed.opts.json !== true) {
      const decision = result.decision || result;
      if (decision.suggestedTools?.length) console.log('  可用 MCP（待执行） ' + decision.suggestedTools.join('、'));
      for (const constraint of decision.constraints || []) console.log(`  约束: ${constraint}`);
      for (const gap of decision.gaps || []) console.log(`  gap: ${gap.reason || decision.reason}；建议: ${gap.suggestion}`);
      if (decision.question) console.log(`  待明确: ${decision.question}`);
    }
    return result;
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
export function taskStatus(opts = {}) {
  const options = taskOptions(opts);
  const status = readTestStatus(options);
  return { ...status, constraintsFresh: status.decision ? !status.planStale : null,
    installation: inspectInstallation(options.projectRoot), gapSuggestions: protocol.listGaps(options) };
}
export function cmdStatus(parsed) {
  try {
    const result = taskStatus(parsed.opts);
    console.log(parsed.opts.json === true ? JSON.stringify(result, null, 2) : protocol.formatStatus(result));
    return result;
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
export function hostDiagnostic(opts = {}) {
  const report = inspectHostReport(opts.root, opts.host);
  const installation = inspectInstallation(report.projectRoot);
  return { ...report, installation, details: inspectHost(report.projectRoot, report.host, report), compliance: 'unverified' };
}
export function cmdDoctorHost(parsed) {
  try {
    const result = hostDiagnostic(parsed.opts);
    console.log(parsed.opts.json === true ? JSON.stringify(result, null, 2) : protocol.formatHostDiagnostic(result));
    if (result.entryReadiness !== 'ready' || result.installation.integrity !== 'verified') process.exitCode = 1;
    return result;
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
