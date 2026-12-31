/**
 * cli/commands/quality.js — audit / fix / e2e-check / gate
 */
import { existsSync, readFileSync, mkdirSync, writeFileSync as fsWriteFileSync } from "node:fs";
import { join } from "node:path";
import { audit, prepareFix } from "../../test-audit.js";
import { e2eCheck } from "../../e2e-check.js";
import { runGate } from "../../gate.js";
import { appendHistory, renderAuditReport } from "../../report-dimensions.js";
import { computePlanHash } from "../../plan-hash.js";
import { applyFix } from "../../fix-execution.js";
import { resolveReportsDir } from "../context.js";
import { parseThreshold } from "../args.js";
import { observe, observeSync, printExecution } from "../../observed-execution.js";
import { pushWebhook } from "../webhook.js";
import { collectFixTargets } from "../../fix-targets.js";

export function cmdAudit(parsed) {
  const target = parsed.opts.target || parsed.positional[0] || ".";
  console.log(`\n[audit] 审计测试代码: ${target}\n`);

  const result = observeSync("audit", parsed.opts, [target], () => audit(target));
  printExecution(result);
  if (result.error) {
    console.error(`❌ ${result.error}\n`);
    process.exitCode = 1;
    return;
  }

  console.log(`规则 T1-T25，扫描结果：\n`);
  console.log(`  致命(fatal):   ${result.bySeverity.fatal}`);
  console.log(`  错误(error):   ${result.bySeverity.error}`);
  console.log(`  警告(warning): ${result.bySeverity.warning}`);
  console.log(`  总计:          ${result.total}\n`);

  if (result.findings.length > 0) {
    console.log("问题明细：\n");
    for (const f of result.findings) {
      const icon = f.severity === "fatal" ? "🔴" : f.severity === "error" ? "❌" : "⚠️";
      console.log(`  ${icon} [${f.rule}] ${f.file.replace(process.cwd(), ".")}: ${f.message}`);
      if (f.suggestion) console.log(`    建议 · ${f.suggestion}`);
    }
  }

  console.log(`\n${result.pass ? "✅" : "⚠️"} 审计${result.pass === null ? "未验证" : result.pass ? result.bySeverity.warning ? "通过，仍有警告" : "通过" : "未通过"}（${result.level}）`);
  if (result.unverifiedReason) console.log(`  ${result.unverifiedReason}`);
  for (const entry of result.skippedEntries || []) console.log(`  未检查: ${entry.path}（${entry.reason}）`);

  const fmt = parsed.opts.format || parsed.opts.f;
  const reportsDir = resolveReportsDir(parsed.opts);
  mkdirSync(reportsDir, { recursive: true });
  const auditMd = join(reportsDir, "audit-报告.md");
  fsWriteFileSync(auditMd, renderAuditReport(result, target), "utf-8");
  const auditJson = join(reportsDir, "audit-result.json");
  fsWriteFileSync(auditJson, JSON.stringify(result, null, 2), "utf-8");
  appendHistory(reportsDir, { kind: "audit", runId: result.runId, pass: result.pass, level: result.level, file: auditMd });
  console.log(`审计维度报告已写入: ${auditMd}`);
  if (fmt === "json") {
    console.log(`JSON 结果: ${auditJson}`);
  }
  console.log();

  // CI 卡门：审计不通过时非零退出（fatal/error 存在即阻断）
  if (!result.pass) {
    process.exitCode = 1;
  }
}

export function cmdFix(parsed) {
  const target = parsed.opts.target || parsed.positional[0] || ".";
  const dryRun = parsed.opts["dry-run"] === true;

  console.log(`\n[fix] ${dryRun ? "[预览] " : ""}修复测试代码反模式: ${target}\n`);

  let collected;
  try { collected = collectFixTargets(target, { projectRoot: parsed.opts.root || process.cwd() }); }
  catch (error) { console.error(`❌ ${error.message}（${error.code || "FIX_TARGET_ERROR"}）`); process.exitCode = 1; return; }
  const { files, skippedEntries, pendingWrites, details } = prepareFix(collected);
  for (const entry of skippedEntries) console.log(`  未修复: ${entry.path}（${entry.reason}）`);
  if (skippedEntries.length) {
    console.error("⚠️ 修复范围不完整（partial），请审查跳过项或缩小目标复验");
    process.exitCode = 1;
  }
  if (!files.length) {
    console.error("❌ 没有可核实的 Playwright 用例，请选择直接导入 test 的 *.spec 或 *.test 文件");
    process.exitCode = 1;
    return;
  }
  for (const { file, fixes } of details) {
    console.log(`  ${file.replace(process.cwd(), ".")}: ${[...new Set(fixes.map(f => f.desc))].join(", ")}`);
  }
  if (dryRun) {
    console.log(`\n[预览] ${pendingWrites.length}/${files.length} 个文件待修复，未写入。\n`);
    return;
  }
  const result = applyFix(parsed.opts, { files, pendingWrites, skippedEntries }, computePlanHash(pendingWrites));
  printExecution(result);
  const check = result.staticCheck;
  if (!check) {
    console.error(`❌ 写入失败: ${result.error || JSON.stringify(result.errors)}${result.rollbackErrors?.length ? ` 回滚失败: ${JSON.stringify(result.rollbackErrors)}` : ""}`);
    process.exitCode = 1;
    return;
  }
  console.log(`\n已修改 ${pendingWrites.length}/${files.length} 个文件。静态复验剩余致命 ${check.fatal} / 错误 ${check.error} / 警告 ${check.warning}。`);
  if (!check.pass) {
    for (const entry of check.failures) console.error(`  复验未通过: ${entry.file}（${entry.reason}）`);
    console.error(`请用 wl-skills-test audit --target ${target} 查看待处理项。`);
    process.exitCode = 1;
  }
  console.log("未执行项目脚本，请在项目的测试环境运行受影响用例。");
}

// CLI 与 MCP 复用同一套候选路径筛选，写入前还需核实 Playwright 调用。
export function collectFixFiles(target, options) {
  return collectFixTargets(target, options).files;
}

export async function cmdE2eCheck(parsed) {
  const target = parsed.opts.target || "./e2e";

  const result = await observe("e2e-check", parsed.opts, [target], () => e2eCheck(target));
  printExecution(result);
  if (result.error) {
    console.error(`❌ ${result.error}\n`);
    process.exitCode = 1;
    return;
  }

  console.log(`\n[e2e-check] E2E 工程强校验 — ${target}（${result.totalSpecs} 个 spec）\n`);
  for (const c of result.checks) {
    console.log(`  ${c.pass === null ? "⚠️" : c.pass ? "✅" : "❌"} ${c.name}: ${c.detail}`);
  }

  if (result.findings.length > 0) {
    console.log(`\n违规明细（${result.findings.length}）:\n`);
    for (const f of result.findings) {
      console.log(`  ${f.severity === "fatal" ? "🔴" : f.severity === "error" ? "❌" : "⚠️"} [${f.severity}] ${f.file}: ${f.message}`);
    }
  }

  console.log(`\n结论: ${result.pass === null ? "⚠️ 未验证" : result.pass ? "✅ 通过" : "❌ 未通过"}\n`);
  if (!result.pass) {
    process.exitCode = 1;
  }
}

export async function cmdGate(parsed) {
  const { opts } = parsed;

  if (!opts["audit-dir"] && !opts["e2e-dir"] && !opts["smoke-result"] && !opts.defects && !opts["perf-current"]) {
    console.log(`
用法: wl-skills-test gate [检查项...]

聚合所选质量检查（提供哪项查哪项，任一失败 exit 1）:
  --audit-dir <目录>        测试代码审计（T1-T25，fatal/error=0）
  --e2e-dir <目录>          E2E 工程强校验（归属闭环/安全标记/隔离声明）
  --smoke-result <json>     冒烟通过率 ≥95%（run-api --json 产物）
  --defects <json> --cases <N>  DI 质量门（须与实际执行计数一致）
  --round-results <json>       DI 各轮执行摘要数组；也可复用 --smoke-result
  --perf-current <jtl> --perf-baseline <jtl> [--perf-threshold 15]  性能基线
  --webhook <url> [--webhook-type wecom|dingtalk|raw]  结论推送

示例:
  wl-skills-test gate --audit-dir ./tests --e2e-dir ./e2e --smoke-result smoke.json --defects defects.json --cases 150
`);
    process.exitCode = 2; // 用法错误（未提供任何检查项）
    return;
  }

  const result = await observe("gate", opts, [opts["audit-dir"], opts["e2e-dir"], opts["smoke-result"], opts.defects, opts["round-results"], opts["perf-current"], opts["perf-baseline"]], () => runGate({
    auditDir: opts["audit-dir"],
    e2eDir: opts["e2e-dir"],
    smokeResult: opts["smoke-result"],
    defects: opts.defects,
    cases: typeof opts.cases === "string" && opts.cases.trim() ? Number(opts.cases) : opts.cases,
    roundResults: opts["round-results"],
    perfCurrent: opts["perf-current"],
    perfBaseline: opts["perf-baseline"],
    perfThreshold: parseThreshold(opts["perf-threshold"]),
  }));

  printExecution(result);
  if (result.error) {
    console.error(`❌ ${result.error}\n`);
    process.exitCode = 1;
    return;
  }

  console.log(`\n===== 质量门（聚合）=====\n`);
  if (result.inputErrors?.length) {
    for (const e of result.inputErrors) console.error(`  ✗ 输入错误: ${e}`);
    console.error("\n❌ 输入无效，阻断（fail-closed）\n");
    process.exitCode = 1;
    return;
  }
  for (const c of result.checks) {
    console.log(`  ${c.pass ? "✓" : "✗"} ${c.name}: ${c.detail}`);
  }
  console.log(`\n${result.summary.verdict}（${result.summary.passed}/${result.summary.total} 通过）\n`);
  appendHistory(resolveReportsDir(opts), { kind: "gate", runId: result.runId, pass: result.pass, failed: result.summary.failed });

  // webhook 推送（失败仅告警，不改变门禁结论）
  if (opts.webhook) {
    try {
      const pushed = await pushWebhook(opts.webhook, opts["webhook-type"] || "wecom", result.summary.verdict, result.checks);
      console.log(pushed.ok ? `webhook 已推送: ${pushed.status}` : `webhook 推送失败: ${pushed.detail}`);
    } catch (e) {
      console.log(`webhook 推送异常: ${e.message}`);
    }
  }

  if (!result.pass) process.exitCode = 1;
}
