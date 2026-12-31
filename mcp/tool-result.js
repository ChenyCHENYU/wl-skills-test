/** One MCP result boundary for embedded and stdio callers. Domain evidence stays intact. */
import protocol from "../lib/task-observability.cjs";
import { taskOptions, readTestStatus } from "../lib/observed-execution.js";
import { PKG } from "../lib/cli/context.js";
import { validateToolOutput } from "./result-schema.js";

function receiptView(payload, context) {
  if (!payload.execution?.recordPath || !payload.runId) return { record: payload.notice ? payload : {}, unavailable: "" };
  try {
    const record = readTestStatus(taskOptions({ root: context.projectRoot || process.cwd(), runId: payload.runId }));
    const matched = record.records.some(item => item.kind === "tool-finished" && item.eventId === payload.execution.receiptId);
    if (!matched) return { record: {}, unavailable: "\n执行回执不可用：当前项目未找到对应工具完成记录" };
    return { record, unavailable: "" };
  } catch (error) { return { record: {}, unavailable: `\n执行回执不可用：${error.message}` }; }
}

export function toolResult(value, context = {}) {
  let payload = value && typeof value === "object" && !Array.isArray(value) ? value : { value };
  const generatedReport = context.tool === "wls_test_report_generate" && payload.reportStatus === "generated";
  const qualityFailed = ["pass", "passed", "valid", "ready"].some(key => payload[key] === false)
    || payload.validationStatus === "failed" || payload.execution?.validationStatus === "failed" || payload.releaseDecision === "blocked";
  let failed = Boolean(payload.error || payload.inputErrors?.length || payload.ok === false || payload.success === false
    || (!generatedReport && qualityFailed) || payload.execution?.executionStatus === "failed"
    || ["blocked", "failed"].includes(payload.state));
  let structuredContent = { ...payload, ok: !failed };
  if (!validateToolOutput(context.tool, structuredContent)) {
    payload = {
      error: "MCP 输出契约验证失败；如操作可能已执行，请用同一 runId 查询回执后再决定是否重试",
      errorCode: "INVALID_TOOL_OUTPUT", ...(typeof payload.runId === "string" ? { requestedRunId: payload.runId } : {}),
    };
    failed = true;
    structuredContent = { ...payload, ok: false };
  }
  const { record, unavailable } = receiptView(payload, context);
  const mcpOutcome = context.mcpOutcome || (failed ? "failed" : payload.dryRun === true ? "preview" : "returned");
  const summary = protocol.formatExecutionReceipt(record, { tool: context.tool, packageName: PKG.name, packageVersion: PKG.version, mcpOutcome });
  const report = !failed && generatedReport ? `\n报告=已生成；质量验证=${payload.quality.validationStatus}；质量判定=${payload.quality.decision}` : "";
  const failure = failed && typeof payload.error === "string" ? `\n工具结果：${payload.error}` : "";
  const details = [];
  if (context.tool === "wls_test_audit" && payload.pass === true && payload.bySeverity?.warning) {
    const findings = payload.topFindings || payload.findings || [];
    const first = findings.find(item => item.severity === "warning");
    const file = first?.file?.split(/[\\/]/).at(-1)?.replace(/[\r\n]/g, " ").slice(0, 120);
    details.push(`静态审计通过，仍有 ${payload.bySeverity.warning} 项警告。` + (first
      ? `先看 ${first.rule} · ${file}。${first.suggestion || ""}` : "请查看审计报告。"));
  }
  if (context.tool === "wls_test_audit" && payload.execution?.executionStatus === "completed" && payload.pass === false) {
    const findings = payload.topFindings || payload.findings || [];
    const first = findings.find(item => item.severity === "fatal") || findings.find(item => item.severity === "error");
    const file = first?.file?.split(/[\\/]/).at(-1)?.replace(/[\r\n]/g, " ").slice(0, 120);
    const location = first ? "先看 " + first.rule + (file ? " · " + file : "") + "。" : "请查看审计报告。";
    details.push("静态审计已完成，检查未通过。" + location);
    if (payload.byRule?.T3) details.push("T3 需要核对真实断言。为缺少断言或仅有占位断言的用例补上业务结果校验，再用同一任务号复查。");
  }
  if (context.tool === "wls_test_task" && payload.records && payload.validationStatus === "failed") {
    details.push("已读取任务记录，仍有检查未通过。请核对失败项，保留原任务号复验。");
  }
  const plan = payload.decision || payload;
  if (context.tool === "wls_test_task" && !payload.records && plan.status === "matched") {
    if (plan.suggestedTools?.length) details.push("可用 MCP（待执行） " + plan.suggestedTools.join("、") + "。执行前核对范围与授权。");
    if (plan.requiredChecks?.includes("review:failure-evidence")) {
      details.push("只查看已有测试结果，本轮不重跑。" + (plan.history?.question || plan.history?.hint || ""));
    }
    if (plan.requiredChecks?.includes("api-query-assertions")) details.push("仅检查列表和详情。沿用本次 runId 和 readOnly=true，跳过全部写操作。");
    if (plan.requiredChecks?.includes("review:scenario-coverage")) details.push("静态审计后逐个核对场景断言，未运行的场景保留待验证。");
  }
  if (payload.readOnly && context.tool === "wls_test_run_api" && !payload.error) {
    details.push(payload.decision || payload.summary?.decision || "仅查询，未执行写入和清理。");
  }
  if (payload.attention) {
    const { step, total, remaining, validationStatus, pendingChecks } = payload.attention;
    const next = validationStatus === "stale" ? "依据已变化，请重新核对任务范围后复验"
      : validationStatus === "failed" ? "先查看失败检查和对应文件"
      : pendingChecks.length ? "待核对 " + pendingChecks.join("、") : "请核对未完成的检查";
    details.push("请看第 " + step + "/" + total + " 步，" + next + "。还有 " + remaining + " 步未通过核验。");
  }
  if (payload.generation) details.push(`已记录 ${payload.generation.files.length} 个产物，尚未执行测试。`);
  if (payload.caseCount !== undefined) details.push(`用例 ${payload.caseCount} 条${payload.writtenTo ? '，已保存到 ' + payload.writtenTo : '，仅预览'}。`);
  if (payload.smokeCount !== undefined) details.push(`已选 ${payload.smokeCount} 个冒烟用例，尚未执行。`);
  if (payload.templates) details.push(`可用模板 ${payload.templates.map(t => t.id).join('、')}。`);
  if (payload.planHash) details.push('确认时请核对 planHash=' + payload.planHash);
  if (payload.hint) details.push(payload.hint);
  if (payload.staticCheck) details.push(`静态复验${payload.staticCheck.pass ? "通过" : "未通过"}，已写入 ${payload.written} 个文件。`);
  if (payload.detailHint && payload.records) details.push(payload.detailHint);
  if (payload.generation?.files.length && !payload.generation.complete) details.push("有效产物不足，当前生成任务仍待核验。");
  if (payload.standards) details.push(payload.standards.map(s => s.id + " " + s.title).join("\n"));
  const content = [{ type: "text", text: [summary + unavailable + report + failure, ...details].join("\n") }];
  if (process.env.WL_TEST_MCP_TEXT_JSON === "1") content.push({ type: "text", text: JSON.stringify(structuredContent) });
  return {
    content,
    structuredContent,
    ...(failed ? { isError: true } : {}),
  };
}

export function toolFailure(error, extra = {}, context = {}) {
  return toolResult({ error: error.message || String(error), errorCode: error.code || "TOOL_EXECUTION_ERROR", ...extra }, context);
}
