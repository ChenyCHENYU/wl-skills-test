/**
 * compact.js — 大结果的紧凑摘要（v0.16.0 token 经济学）
 *
 * 原则：AI/MCP 消费「摘要 + 失败 TopN + 诊断指引」即可决策；
 * 全量数据（快照/全部用例/完整报告）一律落文件，按需 detail:"full" 或读文件。
 * 一个典型 run-api 全量结果含逐步骤报文快照（数十 KB 起），摘要控制在 ~1-2KB。
 */

// Input filenames and hashes are already in the correlated report. Returning
// every file again is expensive on a directory-sized audit.
function compactProvenance(value) {
  if (!value?.sources || value.sources.length <= 8) return value;
  const { sources, ...identity } = value;
  return { ...identity, sourceCount: sources.length, sourcesOmitted: true };
}

/** run-api 结果 → 紧凑摘要 */
export function compactApiResult(result, { topN = 5 } = {}) {
  if (!result || result.error) return result;
  const s = result.summary || {};
  const failures = (result.results || [])
    .filter((r) => r.status === "fail" || r.status === "error")
    .slice(0, topN)
    .map((r) => ({ id: r.id, name: r.name, kind: r.kind, status: r.status, reason: r.reason, hint: r.hint ?? null }));
  return {
    runId: result.runId, profile: result.profile, profileSourceChanged: result.profileSourceChanged,
    ...(result.readOnly ? { readOnly: true } : {}),
    provenance: compactProvenance(result.provenance), execution: result.execution, correlatedResultFile: result.correlatedResultFile,
    pass: s.pass,
    decision: s.decision,
    entity: s.entity,
    steps: { total: s.total, passed: s.passed, failed: s.failed, errors: s.errors, skipped: s.skipped, warned: s.warned },
    assertions: s.assertions,
    negatives: s.negatives,
    permissions: s.permissions,
    driftCounts: s.drift ? { missing: s.drift.missing.length, extra: s.drift.extra.length, typeMismatch: s.drift.typeMismatch.length } : undefined,
    cleanup: s.cleanup,
    dimensionCoverage: s.dimensionCoverage,
    auth: s.auth,
    failures,
    failureTotal: (s.failed ?? 0) + (s.errors ?? 0),
    fullResultFile: result.resultFile,
    hint: failures.length > 0 ? "失败诊断见 failures[].hint；全量步骤与报文快照见 fullResultFile（或传 detail:'full'）" : null,
  };
}

/** audit 结果 → 紧凑摘要 */
export function compactAuditResult(result, { topN = 10 } = {}) {
  if (!result || result.error) return result;
  return {
    runId: result.runId, provenance: compactProvenance(result.provenance), execution: result.execution, correlatedResultFile: result.correlatedResultFile,
    pass: result.pass,
    validationStatus: result.validationStatus,
    unverifiedReason: result.unverifiedReason,
    skippedEntries: (result.skippedEntries || []).slice(0, topN),
    level: result.level,
    total: result.total,
    bySeverity: result.bySeverity,
    byRule: result.byRule,
    topFindings: (result.findings || []).slice(0, topN).map((f) => ({
      rule: f.rule,
      severity: f.severity,
      file: f.file,
      message: String(f.message).slice(0, 160),
      ...(f.suggestion ? { suggestion: f.suggestion } : {}),
    })),
    findingTotal: result.total,
    hint: result.unverifiedReason || (result.total > 0 && result.findings?.length && result.findings.every(f => f.rule === "T1" || f.rule === "T5")
      ? "请按实际数据准备与清理方式补充钩子，再用同一任务号复查。"
      : result.total > 0 ? "修复入口: wl-skills-test fix --target <目录> --dry-run（只预览）；全量明细见 audit-result.json" : null),
  };
}

/** report 结果 → 紧凑摘要 */
export function compactReportResult(result, { reportFile } = {}) {
  if (!result || result.error) return result;
  const failing = (result.checks || []).filter((c) => !c.pass);
  return {
    runId: result.runId, provenance: result.provenance, execution: result.execution, correlatedResultFile: result.correlatedResultFile,
    pass: result.pass,
    decision: result.decision,
    score: result.score,
    failingChecks: failing.map((c) => ({ name: c.name, detail: c.detail })),
    snapshot: result.snapshot,
    reportFile,
    hint: failing.length > 0 ? `存在 ${failing.length} 个未达标项（见 failingChecks）；完整报告: ${reportFile ?? "report 命令产物"}` : "全部达标",
  };
}

// Keep counts for every check. Reserve the first slots for actual failures
// even when hundreds of successful checks precede them.
function compactTool({ tool, eventId, planEventId, recordPath, executionStatus, validationStatus, checkedFiles, checks = [], summary }) {
  const checkCounts = {};
  const failed = [], pending = [];
  for (const { id, status } of checks) {
    checkCounts[status] = (checkCounts[status] || 0) + 1;
    if (status === 'failed' && failed.length < 8) failed.push({ id, status });
    else if (!['passed', 'failed', 'not-applicable'].includes(status) && pending.length < 8) pending.push({ id, status });
  }
  const shown = checks.length <= 12 ? checks.map(({ id, status }) => ({ id, status })) : [...failed, ...pending].slice(0, 8);
  return { tool, eventId, planEventId, recordPath, executionStatus, validationStatus, summary,
    checkedCount: checkedFiles?.length || 0, checkCounts, checks: shown, omittedChecks: checks.length - shown.length };
}

function attentionStep(steps = []) {
  const open = steps.filter(step => !['passed', 'not-applicable'].includes(step.validationStatus));
  const step = open.find(item => item.validationStatus === 'failed') || open[0];
  if (!step) return undefined;
  return { step: steps.indexOf(step) + 1, total: steps.length, remaining: open.length,
    planEventId: step.planEventId, validationStatus: step.validationStatus, pendingChecks: step.pendingChecks.slice(0, 3) };
}

/** Keep stable event IDs for drill-down. The local ledger retains the exact snapshots. */
export function compactTask(result) {
  if (!result?.notice || (!result.records && !result.decision?.status)) return result;
  const { inputSnapshot, ruleSnapshot, configSnapshot, resourceOverrides, records, tools, ...view } = result;
  if (view.decision) {
    const { taskEvidence, candidates, fileEvidence, ruleRefs, ...decision } = view.decision;
    view.decision = decision;
  }
  if (records) {
    view.records = records.map(({ kind, eventId, recordedAt, tool, recordPath, executionStatus, validationStatus }) =>
      ({ kind, eventId, recordedAt, tool, recordPath, executionStatus, validationStatus }));
    view.tools = tools.map(compactTool);
    view.attention = attentionStep(view.taskSteps);
  }
  view.detailHint = '用相同 runId 查询 status 并传 detail=full，可查看完整事件、检查明细和文件哈希。';
  return view;
}
