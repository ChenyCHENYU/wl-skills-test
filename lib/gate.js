/**
 * gate.js — 质量门聚合入口（v0.10.0）
 *
 * 一条命令聚合全部卡门检查（复用各 lib，不再拼 4 条命令）：
 *   wl-skills-test gate --audit-dir ./tests --e2e-dir ./e2e \
 *     --smoke-result smoke.json --defects defects.json --cases 150 \
 *     --perf-current result.jtl --perf-baseline baseline.jtl [--webhook <url>]
 *
 * 检查项（提供的才执行，全部通过 exit 0，任一失败 exit 1）:
 *   1. 测试代码审计（fatal=0 且 error=0）
 *   2. E2E 工程强校验（e2eCheck）
 *   3. 冒烟通过率 ≥95%
 *   4. DI 质量门（密度<0.3 / 致命严重全关闭 / 模块收敛）
 *   5. 性能基线对比（劣化即失败）
 *   6. （可选）webhook 推送结论
 */

import { existsSync } from "node:fs";
import { audit } from "./test-audit.js";
import { e2eCheck } from "./e2e-check.js";
import { perfCompare } from "./perf-compare.js";
import { calculateDI, smokeRatePass } from "./test-codegen.js";
import { readJsonFile } from "./shared/utils.js";
import { DI_MAX_DENSITY, SMOKE_PASS_RATE } from "./shared/thresholds.js";
import { smokeEvidence } from "./gate-evidence.js";

export async function runGate(opts = {}) {
  const checks = [];
  const inputErrors = [];
  const checkedFiles = new Set();
  let smokeExecution;

  // 1. 测试代码审计
  if (opts.auditDir) {
    if (!existsSync(opts.auditDir)) {
      inputErrors.push(`审计目录不存在: ${opts.auditDir}`);
    } else {
      const r = audit(opts.auditDir);
      if (r.error) inputErrors.push(`审计失败: ${r.error}`);
      else if (r.pass === null) inputErrors.push(`审计未验证: ${r.unverifiedReason}`);
      else {
        for (const check of r.executedChecks) for (const file of check.evidencePaths || []) checkedFiles.add(file);
        checks.push({ name: "测试代码审计（fatal=0）", pass: r.bySeverity.fatal === 0, detail: `fatal=${r.bySeverity.fatal} error=${r.bySeverity.error} warning=${r.bySeverity.warning}` });
        checks.push({ name: "测试代码审计（error=0）", pass: r.bySeverity.error === 0, detail: `T 规则违规 ${r.total} 项` });
      }
    }
  }

  // 2. E2E 工程强校验
  if (opts.e2eDir) {
    if (!existsSync(opts.e2eDir)) {
      inputErrors.push(`E2E 目录不存在: ${opts.e2eDir}`);
    } else {
      const r = await e2eCheck(opts.e2eDir);
      if (r.error) inputErrors.push(`e2e-check 失败: ${r.error}`);
      else {
        for (const c of r.checks) checks.push({ name: `E2E: ${c.name}`, pass: c.pass, detail: c.detail });
        for (const file of r.checkedFiles || []) checkedFiles.add(file);
        if (r.validationStatus === 'unverified') inputErrors.push('E2E 未验证：测试文件为空或文件范围不完整');
        if (r.pass === false && r.checks.every(c => c.pass !== false)) {
          checks.push({ name: 'E2E: 文件扫描完整性', pass: false, detail: '存在未纳入常规规则计数的违规，见 E2E 检查结果' });
        }
      }
    }
  }

  // 3. 冒烟通过率
  if (opts.smokeResult) {
    if (!existsSync(opts.smokeResult)) {
      inputErrors.push(`冒烟结果不存在: ${opts.smokeResult}`);
    } else {
      const { data: smoke, error } = readJsonFile(opts.smokeResult);
      if (error) {
        inputErrors.push(`冒烟结果解析失败: ${error}`);
      } else {
        const evidence = smokeEvidence(smoke);
        if (evidence.error) {
          inputErrors.push(`冒烟结果解析失败: ${evidence.error}`);
        } else {
          checkedFiles.add(opts.smokeResult);
          smokeExecution = smoke;
          checks.push({ name: `冒烟通过率 ≥ ${SMOKE_PASS_RATE}% 且执行证据无失败`,
            pass: smokeRatePass(evidence.rate) && evidence.pass, detail: `${evidence.rate}%；执行 ${evidence.executed}，失败 ${evidence.counts.failed}，错误 ${evidence.counts.errors}` });
        }
      }
    }
  }

  // 4. DI 质量门（含模块收敛——与 scripts/quality-gate.js 同口径，单一实现于 calculateDI）
  if (opts.defects) {
    if (!existsSync(opts.defects)) {
      inputErrors.push(`缺陷文件不存在: ${opts.defects}`);
    } else {
      const { data: defects, error } = readJsonFile(opts.defects);
      if (error) {
        inputErrors.push(`缺陷数据解析失败: ${error}`);
      } else if (!Array.isArray(defects)) {
        inputErrors.push("缺陷数据解析失败: 必须是 JSON 数组");
      } else {
        checkedFiles.add(opts.defects);
        let roundResults = opts.roundResults;
        if (typeof roundResults === "string") {
          const loaded = readJsonFile(roundResults);
          if (loaded.error) inputErrors.push(`DI 执行数据解析失败: ${loaded.error}`);
          else { checkedFiles.add(roundResults); roundResults = loaded.data; }
        }
        const di = calculateDI(defects, opts.cases, { roundResults: roundResults ?? (smokeExecution ? [smokeExecution] : undefined) });
        if (di.releaseDecision === "unverified") inputErrors.push(...di.evidence.errors.map(error => `DI 未验证: ${error}`));
        checks.push({ name: "DI 实际执行证据", pass: di.releaseChecks.executionEvidence.pass, detail: `执行 ${di.evidence.executed}，失败 ${di.evidence.failed}` });
        checks.push({ name: `DI 密度 < ${DI_MAX_DENSITY}`, pass: di.releaseChecks.diDensity.pass, detail: String(di.diDensity) });
        checks.push({ name: "致命缺陷全部关闭", pass: di.releaseChecks.fatalClosed.pass, detail: `已关闭: ${di.releaseChecks.fatalClosed.value}/${di.releaseChecks.fatalClosed.required}` });
        checks.push({ name: "严重缺陷全部关闭", pass: di.releaseChecks.criticalClosed.pass, detail: `已关闭: ${di.releaseChecks.criticalClosed.value}/${di.releaseChecks.criticalClosed.required}` });
        const mc = di.releaseChecks.moduleConvergence;
        checks.push({
          name: "最差模块 DI 收敛 ≤20%",
          pass: mc.pass,
          detail: mc.worstModule ? `最差: ${mc.worstModule.module} (DI=${mc.worstModule.di})` : "无模块数据",
        });
      }
    }
  }

  // 5. 性能基线
  if (opts.perfCurrent || opts.perfBaseline) {
    if (!opts.perfCurrent || !opts.perfBaseline) {
      inputErrors.push("性能对比需要同时提供 --perf-current 与 --perf-baseline");
    } else {
      const r = await perfCompare({ currentPath: opts.perfCurrent, baselinePath: opts.perfBaseline, threshold: opts.perfThreshold });
      if (r.error) inputErrors.push(`性能对比失败: ${r.error}`);
      else {
        checkedFiles.add(opts.perfCurrent);
        checkedFiles.add(opts.perfBaseline);
        checks.push({ id: "performance-baseline", name: "性能基线（无劣化）", pass: !r.regressed, detail: r.summary.verdict });
      }
    }
  }

  if (inputErrors.length > 0) {
    return { pass: false, validationStatus: "unverified", inputErrors, checks };
  }
  if (checks.length === 0) {
    return { error: "未提供任何检查项（--audit-dir/--e2e-dir/--smoke-result/--defects/--perf-current）" };
  }

  const pass = checks.every((c) => c.pass);
  return {
    pass,
    checkedFiles: [...checkedFiles],
    checks,
    summary: {
      total: checks.length,
      passed: checks.filter((c) => c.pass).length,
      failed: checks.filter((c) => !c.pass).length,
      verdict: pass ? "✅ 所选检查全部通过；发布准入按项目策略核验" : "❌ 所选检查未通过，阻断当前质量门",
    },
  };
}
