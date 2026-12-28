/**
 * report-dimensions.js — 各维度专业测试报告渲染（v0.11.0）
 *
 * 统一产出到使用项目的 test-reports/ 目录：
 *   audit-报告.md / e2e-报告.md / perf-报告.md / api-报告.md（cmdRunApi 复用 generateSmokeReport）
 * 加 history.jsonl 运行历史与趋势（report 命令消费）。
 */

import { readFileSync, writeFileSync, existsSync, appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { performanceEvidence } from "./performance-evidence.js";
import { PERF_P99_SLA, PERF_P99_RELAXED, PERF_ERROR_RATE_MAX } from "./shared/thresholds.js";

// ── 审计维度报告 ────────────────────────────────
export function renderAuditReport(auditResult, target) {
  const r = auditResult;
  const lines = [
    `# 测试代码审计报告`,
    ``,
    `> 审计目标: ${target} · 时间: ${new Date().toISOString()} · 规则集: T1-T25`,
    ``,
    `## 结论`,
    ``,
    `${r.pass === null ? `⚠️ **未验证**：${r.unverifiedReason}` : r.pass ? "✅ **通过**" : `❌ **未通过**（${r.level} 级违规存在）`} — fatal=${r.bySeverity.fatal} / error=${r.bySeverity.error} / warning=${r.bySeverity.warning}，共 ${r.total} 项`,
    ``,
    `## 规则分布`,
    ``,
    `| 规则 | 级别 | 数量 | 说明 |`,
    `|------|------|:----:|------|`,
  ];
  const ruleDesc = {};
  for (const entry of r.skippedEntries || []) lines.push(`> 未检查：${entry.path}（${entry.reason}），不计作已覆盖。`, "");
  for (const f of r.findings) ruleDesc[f.rule] = f.message.split("（")[0];
  const byRule = {};
  for (const f of r.findings) byRule[`${f.rule}|${f.severity}`] = (byRule[`${f.rule}|${f.severity}`] || 0) + 1;
  const keys = Object.keys(byRule).sort();
  if (keys.length === 0) lines.push(`| — | — | 0 | 无违规 |`);
  for (const k of keys) {
    const [rule, sev] = k.split("|");
    lines.push(`| ${rule} | ${sev} | ${byRule[k]} | ${ruleDesc[rule] || ""} |`);
  }
  lines.push(``, `## 文件明细`, ``, `| 文件 | 规则 | 级别 | 说明 |`, `|------|------|------|------|`);
  const files = [...new Set(r.findings.map((f) => f.file))];
  for (const f of r.findings.slice(0, 80)) {
    lines.push(`| ${f.file} | ${f.rule} | ${f.severity} | ${f.message} |`);
  }
  if (files.length > 0) lines.push(``, `涉及文件 ${files.length} 个；修复入口：\`wl-skills-test fix --target ${target} --dry-run\`（只预览）`);
  lines.push(``);
  return lines.join("\n");
}

// ── E2E 维度报告（兼容 Playwright 原生 results.json 与 run-playwright 汇总 json）──
export function parsePlaywrightResults(data) {
  // 原生格式：{ stats: {expected, unexpected, skipped, flaky, duration}, suites: 嵌套 }
  if (data?.stats?.expected !== undefined) {
    const failures = [];
    const counts = { expected: 0, unexpected: 0, skipped: 0, flaky: 0 };
    let inconsistent = Boolean(data.errors?.length);
    const rows = value => {
      if (value === undefined) return [];
      if (!Array.isArray(value) || value.some(row => !row || typeof row !== 'object')) {
        inconsistent = true;
        return [];
      }
      return value;
    };
    const walk = (suites, parents = []) => {
      for (const s of rows(suites)) {
        const titles = [...parents, s.title].filter(Boolean);
        for (const sp of rows(s.specs)) {
          for (const t of rows(sp.tests)) {
            const results = rows(t.results);
            if (Object.hasOwn(counts, t.status)) counts[t.status]++;
            else inconsistent = true;
            if (t.status === 'expected' && (!results.length || results.some(r => r.status !== (t.expectedStatus || 'passed')))) inconsistent = true;
            for (const res of results) {
              if (res.status === "unexpected" || (t.status === "unexpected" && ["failed", "timedOut", "interrupted"].includes(res.status))) {
                failures.push({
                  title: [...titles, sp.title].join(" › "),
                  error: String(res.error?.message || "").split("\n").slice(0, 3).join(" ⏎ "),
                  duration: res.duration,
                });
              }
            }
          }
        }
        walk(s.suites, titles);
      }
    };
    walk(data.suites);
    if (data.suites?.length && Object.keys(counts).some(key => counts[key] !== data.stats[key])) inconsistent = true;
    return {
      format: "playwright-native",
      inconsistent,
      passed: data.stats.expected,
      failed: data.stats.unexpected,
      skipped: data.stats.skipped,
      flaky: data.stats.flaky,
      total: (data.stats.expected || 0) + (data.stats.unexpected || 0) + (data.stats.skipped || 0) + (data.stats.flaky || 0),
      duration: data.stats.duration,
      failures,
    };
  }
  // run-playwright 汇总格式：{ summary: {passed, failed, skipped, flaky, total, passRate} }
  const s = data?.summary || data;
  if (s && (s.passed !== undefined || s.total !== undefined)) {
    const total = s.total ?? (s.passed || 0) + (s.failed || 0) + (s.skipped || 0) + (s.flaky || 0);
    return {
      format: "run-playwright-summary",
      inconsistent: s.pass === false || s.pass === null || Boolean(s.error || s.timedOut || s.outputTruncated),
      passed: s.passed ?? s.expected ?? 0,
      failed: s.failed ?? s.unexpected ?? 0,
      skipped: s.skipped ?? 0,
      flaky: s.flaky ?? 0,
      total,
      duration: undefined,
      failures: [],
    };
  }
  return null;
}

export function completePlaywright(parsed) {
  const { total, passed, failed, skipped, flaky } = parsed;
  return !parsed.inconsistent && Number.isSafeInteger(total) && total > 0 && passed === total && failed === 0 && skipped === 0 && flaky === 0;
}

export function renderE2eReport(parsed, source) {
  const rate = parsed.total > 0 ? Math.round((parsed.passed / parsed.total) * 100) : 0;
  const lines = [
    `# E2E 自动化测试报告`,
    ``,
    `> 数据源: ${source} · 格式: ${parsed.format} · 时间: ${new Date().toISOString()}`,
    ``,
    `| 指标 | 数值 |`,
    `|------|------|`,
    `| 总用例 | ${parsed.total} |`,
    `| 通过 / 失败 / 跳过 / 不稳定 | ${parsed.passed} / ${parsed.failed} / ${parsed.skipped} / ${parsed.flaky} |`,
    `| 通过率 | ${rate}% |`,
    parsed.duration !== undefined ? `| 总耗时 | ${Math.round(parsed.duration / 1000)}s |` : "",
    ``,
    `## 结论`,
    ``,
    completePlaywright(parsed) ? `✅ **通过**（全部用例稳定通过）` : `⚠️ **未通过完整验证**（失败 ${parsed.failed}，跳过 ${parsed.skipped}，不稳定 ${parsed.flaky}）`,
    ``,
  ].filter((l) => l !== "");
  if (parsed.failures.length > 0) {
    lines.push(`## 失败明细（${parsed.failures.length}）`, ``, `| 用例 | 错误（首行） | 耗时 |`, `|------|------|------|`);
    for (const f of parsed.failures.slice(0, 30)) {
      lines.push(`| ${f.title} | ${f.error.replaceAll("\n", " ").replaceAll("|", "\\|").slice(0, 160)} | ${Math.round(f.duration ?? 0)}ms |`);
    }
  }
  lines.push(``);
  return lines.join("\n");
}

// ── 性能维度报告 ────────────────────────────────
export function renderPerfReport(stats, jmxPath) {
  const { error, errorRate } = performanceEvidence(stats);
  const baseline = stats.baselineComparison;
  const conclusion = error ? `未验证（${error}）` : baseline?.error || baseline?.regressed ? '未通过基线对比' : stats.decision ?? '-';
  const lines = [
    `# 性能测试报告`,
    ``,
    `> 脚本: ${jmxPath} · 时间: ${new Date().toISOString()}`,
    ``,
    `| 指标 | 数值 | 判定 |`,
    `|------|------|------|`,
    `| 样本数 | ${stats.samples ?? "-"} | — |`,
    `| P50 / P90 / P95 / P99 | ${stats.p50 ?? "-"} / ${stats.p90 ?? "-"} / ${stats.p95 ?? "-"} / ${stats.p99 ?? "-"} ms | ${error ? "—" : stats.p99 < PERF_P99_SLA ? `✅ P99<${PERF_P99_SLA}ms` : stats.p99 < PERF_P99_RELAXED ? "🟡 峰值放宽" : "❌ 超标"} |`,
    `| 吞吐量 | ${stats.throughput ?? "-"} req/s | — |`,
    `| 错误率 | ${errorRate ?? "-"}% | ${error ? "—" : errorRate < PERF_ERROR_RATE_MAX ? `✅ <${PERF_ERROR_RATE_MAX}%` : "❌"} |`,
    `| 结论 | ${conclusion} | — |`,
    ``,
  ];
  if (Array.isArray(stats.errorsTop) && stats.errorsTop.length > 0) {
    lines.push(`错误分布 TopN:`, ``, `| 接口/标签 | 错误数 |`, `|------|------|`);
    for (const e of stats.errorsTop) {
      lines.push(`| ${String(e.label).replaceAll("|", "\\|")} | ${e.count} |`);
    }
    lines.push(``);
  }
  lines.push(`> 基线对比请执行 \`wl-skills-test perf-compare --current <jtl> --auto-baseline\`（首次自动存档，此后自动对比；劣化即非零退出）。`, ``);
  return lines.join("\n");
}

// ── 运行历史（test-reports/history.jsonl，report 消费为趋势）──
const HISTORY_MAX_LINES = 500; // 长期项目防无限增长（保留最近 N 条，超出裁剪头部）

export function appendHistory(reportsDir, record) {
  mkdirSync(reportsDir, { recursive: true });
  const p = join(reportsDir, "history.jsonl");
  appendFileSync(p, JSON.stringify({ time: new Date().toISOString(), ...record }) + "\n", "utf-8");
  // 轮转：超上限裁剪头部（写回失败不影响本次记录已追加）
  try {
    const lines = readFileSync(p, "utf-8").split("\n").filter(Boolean);
    if (lines.length > HISTORY_MAX_LINES) {
      writeFileSync(p, lines.slice(-HISTORY_MAX_LINES).join("\n") + "\n", "utf-8");
    }
  } catch {
    // 读回失败（并发写窗口）容忍——下次追加会再尝试
  }
}

export function readHistory(reportsDir, kind, limit = 5) {  const p = join(reportsDir, "history.jsonl");
  if (!existsSync(p)) return [];
  // 单行损坏（并发写交错/手动编辑）跳过而不是让 report --trend 整体崩溃
  return readFileSync(p, "utf-8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((r) => r && (kind === undefined || r.kind === kind))
    .slice(-limit);
}

export function renderTrend(history) {
  if (history.length === 0) return "";
  const lines = [
    `## 运行趋势（最近 ${history.length} 次汇总报告）`,
    ``,
    `| 时间 | 结论 | API 通过率 | UI 通过率 | 冒烟判定 |`,
    `|------|------|-----------|----------|---------|`,
  ];
  for (const h of history) {
    lines.push(`| ${String(h.time).replace("T", " ").slice(0, 16)} | ${h.pass ? "✅" : "❌"} | ${h.api ?? "-"}% | ${h.ui ?? "-"}% | ${h.pass ? "通过" : "阻断"} |`);
  }
  lines.push(``);
  return lines.join("\n");
}

// ── SVG 趋势图（v0.19.0）──────────────────────────
// 纯文本 SVG 折线（Markdown 报告可直接内嵌；≥2 个数据点才有意义）
export function renderTrendSvg(series) {
  const points = series
    .map((h, i) => ({ i, api: typeof h.api === "number" ? h.api : null, ui: typeof h.ui === "number" ? h.ui : null, time: String(h.time ?? "").slice(5, 16).replace("T", " ") }))
    .filter((p) => p.api !== null || p.ui !== null);
  if (points.length < 2) return null;

  const W = 560;
  const H = 180;
  const PAD = 32;
  const x = (i) => PAD + (i * (W - PAD * 2)) / (points.length - 1);
  const y = (v) => H - PAD - ((v - 0) * (H - PAD * 2)) / 100;
  const line = (key, color) => {
    const pts = points.filter((p) => p[key] !== null);
    if (pts.length < 2) return "";
    const path = pts.map((p) => `${x(p.i)},${y(p[key])}`).join(" ");
    return `<polyline points="${path}" fill="none" stroke="${color}" stroke-width="2"/>` + pts.map((p) => `<circle cx="${x(p.i)}" cy="${y(p[key])}" r="3" fill="${color}"/>`).join("");
  };
  const labels = points.map((p) => `<text x="${x(p.i)}" y="${H - 8}" font-size="9" text-anchor="middle" fill="#8b949e">${p.time}</text>`).join("");
  return [
    ``,
    `### 趋势图`,
    ``,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" style="max-width:${W}px;background:#fafbfc;border:1px solid #e5e9ef;border-radius:8px">`,
    `<line x1="${PAD}" y1="${y(100)}" x2="${W - PAD}" y2="${y(100)}" stroke="#e5e9ef"/><line x1="${PAD}" y1="${y(50)}" x2="${W - PAD}" y2="${y(50)}" stroke="#e5e9ef" stroke-dasharray="4 4"/>`,
    line("api", "#2d6a9f"),
    line("ui", "#1a7f37"),
    labels,
    `<text x="${PAD}" y="16" font-size="11" fill="#2d6a9f">— API 通过率</text><text x="${PAD + 90}" y="16" font-size="11" fill="#1a7f37">— UI 通过率</text>`,
    `</svg>`,
    ``,
  ].join("\n");
}

export function renderIndex(reportsDir, files) {
  const lines = [
    `# 测试报告索引`,
    ``,
    `> 目录: ${reportsDir} · 生成时间: ${new Date().toISOString()}`,
    ``,
    `| 报告 | 维度 |`,
    `|------|------|`,
  ];
  const dimOf = (f) =>
    /^api/.test(f) ? "接口" : /^e2e|playwright/.test(f) ? "E2E/UI" : /^perf|jmeter/.test(f) ? "性能" : /^audit/.test(f) ? "审计" : /^gate/.test(f) ? "质量门" : /^测试报告/.test(f) ? "汇总" : /^perf-compare/.test(f) ? "基线对比" : "其他";
  for (const f of files.sort()) lines.push(`| [${f}](${f}) | ${dimOf(f)} |`);
  lines.push(``, `历史明细见 history.jsonl；趋势用 \`wl-skills-test report --trend\`。`, ``);
  return lines.join("\n");
}
