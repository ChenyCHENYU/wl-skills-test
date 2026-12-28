/**
 * perf-compare.js — 性能基线对比（自动发现劣化）+ 基线自动管理（v0.18.0）
 *
 * 用法:
 *   wl-skills-test perf-compare --current result.jtl --baseline baseline.jtl
 *   wl-skills-test perf-compare --current result.jtl --auto-baseline          # 首次自动存档，此后自动对比
 *   wl-skills-test perf-compare --current result.jtl --auto-baseline --update-baseline  # 对比后人工确认更新基线
 *
 * 判定（任一命中即劣化，退出码 1）:
 *   - P50/P95/P99 相对劣化超过阈值（默认 15%）
 *   - 错误率绝对上升超过 1 个百分点
 * 基线可来自 jtl（实时解析）/ JSON / --auto-baseline 存档（test-reports/perf-baseline.json）。
 * 基线更新必须显式 --update-baseline（防"慢性漂移"被自动吞掉）。
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { parseJtlResults } from "./executors.js";
import { performanceEvidence } from "./performance-evidence.js";
import { PERF_COMPARE_THRESHOLD, PERF_COMPARE_ERROR_PP } from "./shared/thresholds.js";

/**
 * @param {object} options — { currentPath, baselinePath, threshold, autoBaseline, baselineStorePath, updateBaseline }
 * @returns {Promise<{regressed: boolean, metrics: Array, markdown: string, summary: object}>}
 */
export async function perfCompare(options = {}) {
  const { currentPath, threshold = PERF_COMPARE_THRESHOLD, autoBaseline = false, updateBaseline = false } = options;
  if (!Number.isFinite(threshold) || threshold < 0) return { error: "性能劣化阈值必须为非负有限数值" };

  if (!currentPath || !existsSync(currentPath)) {
    return { error: `当前结果文件不存在: ${currentPath}` };
  }

  // ── 基线解析（显式路径 > auto-baseline 存档）──
  const baselineStorePath = options.baselineStorePath || join(dirname(currentPath), "perf-baseline.json");
  let baselinePath = options.baselinePath;
  let baselineCreated = false;
  if (autoBaseline && baselinePath === undefined) {
    if (!existsSync(baselineStorePath)) {
      baselineCreated = true; // 首次运行：当前结果存档为基线，不做对比
      baselinePath = null;
    } else {
      baselinePath = baselineStorePath;
    }
  }
  if (!baselineCreated && (!baselinePath || !existsSync(baselinePath))) {
    return { error: `基线文件不存在: ${baselinePath}` };
  }

  // Reject aliases of the current file, including a hard-linked destination
  // for --update-baseline. Independent runs can have identical metrics.
  try {
    const source = statSync(currentPath);
    if (!source.isFile()) return { error: "当前结果必须是文件" };
    const paths = [baselinePath];
    if (autoBaseline && updateBaseline && existsSync(baselineStorePath)) paths.push(baselineStorePath);
    for (const file of new Set(paths.filter(Boolean))) {
      const other = statSync(file);
      if (!other.isFile() || (source.ino === other.ino && source.dev === other.dev)) {
        return { error: "请指定独立的性能基线文件，不能与当前结果共用同一文件" };
      }
    }
  } catch { return { error: "无法核对当前结果与基线文件，请检查文件路径和读取权限" }; }

  const current = await loadMetrics(currentPath, "当前结果");
  if (current.error) return current;

  // 首次 auto-baseline：存档并返回"基线已建立"
  if (baselineCreated) {
    writeBaseline(baselineStorePath, current);
    return {
      regressed: false,
      baselineCreated: true,
      baselineStorePath,
      metrics: [],
      summary: { verdict: `首次运行：当前指标已存档为基线（${baselineStorePath}），下次运行自动对比` },
      markdown: `# 性能基线对比\n\n## 基线已建立\n\n首次运行，当前指标已存档为基线：\n\n| 指标 | 数值 |\n|------|------|\n| 样本 | ${current.samples} |\n| P50/P95/P99 | ${current.p50} / ${current.p95} / ${current.p99} ms |\n| 错误率 | ${current.errorRate}% |\n| 吞吐量 | ${current.throughput ?? "-"} req/s |\n\n下次运行将自动对比；劣化需人工 \`--update-baseline\` 才会更新基线（防慢性漂移被吞）。\n`,
    };
  }

  const baseline = await loadMetrics(baselinePath, "基线");
  if (baseline.error) return baseline;

  const metrics = [];
  // 判定使用未舍入的变化量，避免临界劣化被显示精度吞掉。
  const relDelta = (cur, base) => {
    if (base > 0) return ((cur - base) * 100) / base;
    return cur > 0 ? Number.POSITIVE_INFINITY : 0;
  };

  for (const key of ["p50", "p95", "p99"]) {
    const delta = relDelta(current[key], baseline[key]);
    metrics.push({
      metric: key,
      baseline: baseline[key],
      current: current[key],
      deltaPct: delta,
      regressed: delta > threshold,
    });
  }

  const errDelta = current.errorRate - baseline.errorRate;
  metrics.push({
    metric: "errorRate",
    baseline: baseline.errorRate,
    current: current.errorRate,
    deltaPct: errDelta,
    regressed: current.errorRate > baseline.errorRate + PERF_COMPARE_ERROR_PP,
  });

  const regressed = metrics.some((m) => m.regressed);
  const worst = metrics.filter((m) => m.regressed).map((m) => m.metric);

  // 显式确认后才更新基线存档（--update-baseline；防基线慢性漂移被自动吞掉）
  let baselineUpdated;
  if (updateBaseline && autoBaseline) {
    writeBaseline(baselineStorePath, current);
    baselineUpdated = true;
  }

  return {
    regressed,
    metrics,
    worst,
    baselineUpdated,
    baselineStorePath: autoBaseline ? baselineStorePath : undefined,
    summary: {
      verdict: regressed ? `性能劣化（${worst.join(", ")} 超阈值）` : "无劣化（在基线容差内）",
      threshold,
      current: { samples: current.samples, p50: current.p50, p90: current.p90, p95: current.p95, p99: current.p99, errorRate: current.errorRate, throughput: current.throughput },
      baseline: { samples: baseline.samples, p50: baseline.p50, p95: baseline.p95, p99: baseline.p99, errorRate: baseline.errorRate },
    },
    markdown: renderMarkdown(metrics, regressed, worst),
  };
}

function writeBaseline(storePath, metrics) {
  mkdirSync(dirname(storePath), { recursive: true });
  writeFileSync(
    storePath,
    JSON.stringify(
      {
        summary: {
          samples: metrics.samples,
          p50: metrics.p50,
          p90: metrics.p90,
          p95: metrics.p95,
          p99: metrics.p99,
          errorRate: metrics.errorRate,
          throughput: metrics.throughput,
        },
        savedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
    "utf-8",
  );
}

async function loadMetrics(filePath, label) {
  try {
    const data = filePath.endsWith(".jtl") ? await parseJtlResults(filePath) : JSON.parse(readFileSync(filePath, "utf-8").replace(/^\uFEFF/, ""));
    const evidence = performanceEvidence(data, { compare: true });
    if (evidence.error) return { error: label + (data?.error || evidence.error) };
    return { ...(data.summary || data), errorRate: evidence.errorRate };
  } catch (e) {
    return { error: `${label}指标解析失败（${filePath}）: ${e.message}` };
  }
}

function renderMarkdown(metrics, regressed, worst) {
  const lines = [
    `# 性能基线对比`,
    ``,
    `## 判定: ${regressed ? "❌ 劣化（" + worst.join(", ") + "）" : "✅ 无劣化"}`,
    ``,
    `| 指标 | 基线 | 当前 | 变化 | 判定 |`,
    `|------|------|------|------|------|`,
  ];
  for (const m of metrics) {
    const unit = m.metric === "errorRate" ? "%" : "ms";
    const deltaText =
      m.deltaPct === Number.POSITIVE_INFINITY
        ? "基线为 0"
        : m.metric === "errorRate"
          ? `${m.deltaPct > 0 ? "+" : ""}${m.deltaPct}pp`
          : `${m.deltaPct > 0 ? "+" : ""}${m.deltaPct}%`;
    lines.push(`| ${m.metric} | ${m.baseline}${unit} | ${m.current}${unit} | ${deltaText} | ${m.regressed ? "❌ 劣化" : "✅"} |`);
  }
  return lines.join("\n");
}
