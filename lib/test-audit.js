/**
 * test-audit.js — 测试代码审计引擎（v0.13.0 规则表驱动）
 *
 * 确定性规则扫描器（对标 kit R1-R16 / bd B1-B29 / ui R001-R039）
 * 审计对象：Playwright 脚本、JMeter jmx、测试用例文档
 *
 * 架构：每条规则是自包含对象 { id, severity, desc, target, check(ctx) → messages[] }。
 * 新增 T26+ 只需在对应目标数组追加一个对象（元数据/逻辑/文档单点维护），
 * 单规则异常自动隔离（不影响其他规则与整体扫描）。
 *
 * 规则清单：
 *   T1  Playwright 脚本缺少 beforeEach（测试数据泄漏风险）
 *   T2  Playwright 脚本含硬编码 URL/token（安全违规，对应 standard 11）
 *   T3  Playwright 测试块缺少有效断言（无断言或只有常量占位断言）
 *   T4  Playwright 测试名不规范（不以 should/can/验证 等开头）
 *   T5  Playwright 缺少数据清理（无 afterEach/afterAll）
 *   T6  JMeter 脚本缺少聚合报告（无 ResultCollector/SummaryReport）
 *   T7  JMeter 脚本含 ConfigTestElement+TestPlanGui 致命组合
 *   T8  JMeter SteppingThreadGroup 属性名用了驼峰（必须小写空格）
 *   T9  JMeter 脚本缺少响应断言（不验证响应码）
 *   T10 测试用例文档缺少 P0 用例（无最高优先级覆盖）
 *   T11 测试用例缺少断言列（步骤有但预期结果为空）
 *   T12 Playwright 脚本含 waitForTimeout 硬等待
 *   T13 JMeter 缺少参数化数据源（CSVDataSet/__CSVRead/UserParameters 均无）
 *   T14 JMeter ThreadGroup 缺少循环控制器配置
 *   T15 JMeter 缺少 HTTP Header（Content-Type）
 *   T16 JMeter 缺少响应时间 SLA 断言
 *   T17 JMeter PerfMon 监控器配置异常
 *   T18 JMeter 缺少 ramp_time 或 ramp_time=0（瞬间并发）
 *   T19 用例数量低于项目明确声明的下限（无声明不套默认配额）
 *   T20 用例缺少异常场景覆盖
 *   T21 E2E 包含 test.only（假闭环：只跑局部用例）
 *   T22 受控写入 spec 缺安全标记（门禁/账本/清理）
 *   T23 截断 Bearer 前缀（API 验证与清理失去认证方案）
 *   T24 隔离 spec 声明漂移（B 组未 skip/缺声明）
 *   T25 UI 契约 spec 缺 page.route 拦截（真实写入误归模拟）
 */

import { readFileSync, existsSync, readdirSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { isSpecFile } from "./fix-targets.js";
import { join, extname } from "node:path";

const require = createRequire(import.meta.url);
const GOOD_TITLE = /^(should|can|test|验证|检查|列表页|新增|编辑|删除|查询|操作|权限|恢复|按指定)/;
const SEVERITY = { fatal: "fatal", error: "error", warning: "warning", info: "info" };
// Bounded to direct primitive literals and built-in comparisons. Never evaluate source expressions.
const ASSERTION_LITERAL = String.raw`(?:true|false|null|-?\d+(?:\.\d+)?|"[^"\\\r\n]*"|'[^'\\\r\n]*')`;
const CONSTANT_ASSERTION = new RegExp(
  String.raw`^\(\s*${ASSERTION_LITERAL}\s*\)\s*\.\s*(?:not\s*\.\s*)?(?:(?:toBe|toEqual|toStrictEqual)\s*\(\s*${ASSERTION_LITERAL}\s*\)|toBe(?:Truthy|Falsy|Null|Defined|Undefined)\s*\(\s*\))`,
);

// ══ 规则表（新增规则 = 追加对象）════════════════════════════

const PLAYWRIGHT_RULES = [
  {
    id: "T1",
    severity: SEVERITY.warning,
    desc: "Playwright 缺少 beforeEach（测试数据隔离风险）",
    check: ({ content }) =>
      content.includes("beforeEach") || content.includes("beforeAll")
        ? []
        : ["缺少 beforeEach/beforeAll，测试数据可能泄漏"],
  },
  {
    id: "T2",
    severity: SEVERITY.error,
    desc: "Playwright 含硬编码 URL/token（安全违规）",
    check: ({ content }) => {
      const messages = [];
      const urlPattern = /https?:\/\/(?!localhost|127\.0\.0\.1|\$\{|process\.env|BASE_URL)[^\s"'\)]+/g;
      const urlMatches = content.match(urlPattern);
      if (urlMatches) {
        messages.push(`硬编码 URL: ${urlMatches.slice(0, 3).join(", ")}`);
      }
      // Parameterizing a navigation URL must never mask a separate literal token.
      if (/token['"]?\s*[:=]\s*(['"])[^'"\r\n]{20,}\1/i.test(content)) {
        messages.push("硬编码 token（应使用环境变量）");
      }
      return messages;
    },
  },
  {
    id: "T3",
    severity: SEVERITY.error,
    desc: "Playwright 缺少有效断言（无断言或只有常量占位断言）",
    check: ({ blocks }) => {
      const activeBlocks = blocks.filter((b) => !b.explicitlySkipped);
      const noExpectBlocks = activeBlocks.filter((b) => !b.hasExpect);
      const constantOnlyBlocks = activeBlocks.filter((b) => b.hasExpect && !b.hasNonConstantExpect);
      const messages = [];
      if (noExpectBlocks.length) messages.push(
        `${noExpectBlocks.length}/${activeBlocks.length} 个启用的 test 块缺少 expect 断言${noExpectBlocks[0].name ? `（首个: "${noExpectBlocks[0].name}"）` : ""}`,
      );
      if (constantOnlyBlocks.length) messages.push(
        `${constantOnlyBlocks.length}/${activeBlocks.length} 个启用的 test 块只有常量占位断言，未验证被测行为${constantOnlyBlocks[0].name ? `（首个: "${constantOnlyBlocks[0].name}"）` : ""}`,
      );
      return messages;
    },
  },
  {
    id: "T4",
    severity: SEVERITY.warning,
    desc: "Playwright 测试名不规范",
    check: ({ blocks }) =>
      blocks
        .filter((b) => b.name !== null && !GOOD_TITLE.test(b.name))
        .map((b) => `测试名"${b.name}"不规范（建议 should_xxx / 验证_xxx）`),
  },
  {
    id: "T5",
    severity: SEVERITY.warning,
    desc: "Playwright 缺少数据清理（无 afterEach）",
    check: ({ content }) =>
      content.includes("afterEach") || content.includes("afterAll") ? [] : ["缺少 afterEach/afterAll 数据清理"],
  },
  {
    id: "T12",
    severity: SEVERITY.warning,
    desc: "Playwright 含 waitForTimeout 硬等待",
    check: ({ content }) => {
      const waitMatches = content.match(/waitForTimeout\s*\(/g);
      return waitMatches ? [`使用 waitForTimeout 硬等待 ${waitMatches.length} 次（应用 waitForSelector/waitForResponse）`] : [];
    },
  },
  // ── E2E 工程级规则（源自 wl-ui-produce 实战约束，v0.8.0）──
  {
    id: "T21",
    severity: SEVERITY.error,
    desc: "E2E 包含 test.only（假闭环：只跑局部用例）",
    check: ({ content }) =>
      /\btest\.only\s*\(|\btest\.describe\.only\s*\(/.test(content)
        ? ["包含 test.only/describe.only，禁止提交只执行局部用例的测试文件"]
        : [],
  },
  {
    id: "T22",
    severity: SEVERITY.error,
    desc: "受控写入 spec 缺安全标记（门禁/账本/清理）",
    check: ({ base, content }) => {
      const isWriteSpec = /round2|write|controlled/i.test(base) || content.includes("new RunLedger");
      if (!isWriteSpec) return [];
      const absent = ["requireWriteApproval", "new RunLedger", "finally", "cleanupLedger"].filter((marker) => !content.includes(marker));
      return absent.length > 0 ? [`受控写入 spec 缺少安全标记: ${absent.join(", ")}`] : [];
    },
  },
  {
    id: "T23",
    severity: SEVERITY.fatal,
    desc: "截断 Bearer 前缀（API 验证与清理失去认证方案）",
    check: ({ content }) =>
      /\.slice\(\s*["'`]Bearer\s+["'`]\.length\s*\)/.test(content) || /\.substring\(\s*7\s*\)/.test(content)
        ? ["截断 Bearer 前缀会丢失认证方案（应保留完整 Authorization 头）"]
        : [],
  },
  {
    id: "T24",
    severity: SEVERITY.error,
    desc: "隔离 spec 声明漂移（B 组未 skip/缺声明）",
    check: ({ base, content }) => {
      if (!/quarantine|isolat/i.test(base)) return [];
      if (/\btest\(\s*["'`]B\d+/.test(content)) {
        return ["隔离 spec 存在未 skip 的 B 组用例，禁止解除业务流隔离（需先移出隔离清单）"];
      }
      if (!/\btest\.skip\(\s*["'`]B\d+/.test(content)) {
        return ["隔离 spec 未找到明确的 test.skip B 组声明，隔离声明可能已漂移"];
      }
      return [];
    },
  },
  {
    id: "T25",
    severity: SEVERITY.error,
    desc: "UI 契约 spec 缺 page.route 拦截（真实写入误归模拟）",
    check: ({ base, content }) =>
      /ui-contract/i.test(base) && !content.includes("page.route(")
        ? ["UI 契约 spec 未使用 page.route 拦截——若为真实写入请归入 round2 组"]
        : [],
  },
];

const JMETER_RULES = [
  {
    id: "T6",
    severity: SEVERITY.warning,
    desc: "JMeter 缺少聚合报告",
    check: ({ content }) =>
      content.includes("ResultCollector") || content.includes("SummaryReport") ? [] : ["缺少聚合报告/查看结果树"],
  },
  {
    id: "T7",
    severity: SEVERITY.fatal,
    desc: "JMeter ConfigTestElement+TestPlanGui 致命组合",
    check: ({ content }) =>
      content.includes("ConfigTestElement") && content.includes('guiclass="TestPlanGui"')
        ? ["ConfigTestElement 与 TestPlanGui 混用，JMeter 会加载失败"]
        : [],
  },
  {
    id: "T8",
    severity: SEVERITY.fatal,
    desc: "JMeter SteppingThreadGroup 驼峰属性名",
    check: ({ content }) => (checkSteppingThreadGroup(content) ? ["SteppingThreadGroup 属性名用了驼峰（必须小写空格）"] : []),
  },
  {
    id: "T9",
    severity: SEVERITY.warning,
    desc: "JMeter 缺少 JSON 响应码断言",
    check: ({ content }) =>
      content.includes("JSONPathAssertion") || content.includes("ResponseAssertion") ? [] : ["缺少响应断言（不验证响应码/内容）"],
  },
  {
    id: "T13",
    severity: SEVERITY.fatal,
    desc: "JMeter 缺少参数化数据源（CSV/函数/用户参数均无）",
    check: ({ content }) => {
      // 任一参数化形态即合规：CSVDataSet / __CSVRead 函数 / UserParameters（旧实现只认 CSV，误伤合法方案）
      if (content.includes("<CSVDataSet") || content.includes("__CSVRead") || content.includes("<UserParameters")) return [];
      return ["缺少参数化数据源（CSVDataSet/__CSVRead/UserParameters 均无，并发会重复用同一数据）"];
    },
  },
  {
    id: "T14",
    severity: SEVERITY.fatal,
    desc: "JMeter ThreadGroup 缺少循环控制器配置",
    check: ({ content }) => {
      // 精确判定 LoopController 的 loops 配置存在（旧实现"文件任意位置出现 loops 字样"即豁免——注释里提一句就漏检）
      if (!content.includes("<ThreadGroup")) return [];
      if (/name="Loop(Controller)?\.loops"/.test(content) || content.includes("<LoopController")) return [];
      return ["ThreadGroup 缺少 LoopController（每个线程只跑一次）"];
    },
  },
  {
    id: "T15",
    severity: SEVERITY.fatal,
    desc: "JMeter 缺少 HTTP Header（Content-Type）",
    check: ({ content }) =>
      content.includes("HeaderManager") || content.includes("Content-Type") ? [] : ["缺少 HTTP HeaderManager（POST 请求需 Content-Type: application/json）"],
  },
  {
    id: "T16",
    severity: SEVERITY.warning,
    desc: "JMeter 缺少响应时间 SLA 断言",
    check: ({ content }) =>
      content.includes("DurationAssertion") || content.includes("Assertion.response_time") || content.includes("response_time")
        ? []
        : ["缺少响应时间 SLA 断言（建议 P99 < 500ms）"],
  },
  {
    id: "T17",
    severity: SEVERITY.warning,
    desc: "JMeter PerfMon 监控器配置异常",
    check: ({ content }) => {
      if (!content.includes("PerfMonCollector") && !content.includes("PerfMon")) return [];
      return content.includes("4444") || content.includes("tcp-port") ? [] : ["PerfMon 监控器缺少端口配置（默认 4444）"];
    },
  },
  {
    id: "T18",
    severity: SEVERITY.warning,
    desc: "JMeter 缺少 ramp_time 或 ramp_time=0（瞬间并发）",
    check: ({ content }) => {
      // 解析 ramp_time 实际值（支持字面量与 ${__P(rampUp,默认值)} 属性化）；
      // 旧实现只查存在性——ramp_time=0 恰是"瞬时打满"却通过
      const effective = rampUpEffective(content);
      if (effective === null) return ["缺少 ramp_time（瞬间并发冲击服务）"];
      if (effective === 0) return ["ramp_time=0（瞬时打满并发，起压不控速）"];
      return [];
    },
  },
];

const CASES_RULES = [
  {
    id: "T10",
    severity: SEVERITY.error,
    desc: "测试用例缺少 P0 优先级覆盖",
    check: ({ content }) => (content.includes("P0") || content.includes("P1") ? [] : ["缺少 P0/P1 高优先级用例"]),
  },
  {
    id: "T11",
    severity: SEVERITY.warning,
    desc: "测试用例缺少预期结果（断言）",
    check: ({ content }) => {
      const emptyExpect = countEmptyExpectedCells(content);
      const dataRows = countCaseDataRows(content);
      return dataRows > 0 && emptyExpect > dataRows * 0.3 ? [`${emptyExpect}/${dataRows} 行预期结果为空`] : [];
    },
  },
  {
    id: "T19",
    severity: SEVERITY.error,
    desc: "用例数量低于项目明确声明的下限",
    check: ({ content }) => {
      const declaration = content.match(/<!--\s*wl-test:min-cases=(\d+)\s*-->/);
      if (!declaration) return [];
      const minimum = Number(declaration[1]), count = new Set(content.match(/TC-\d+/g) || []).size;
      if (!Number.isSafeInteger(minimum) || minimum < 1) return ['项目用例数量下限必须是正整数'];
      return count < minimum ? [`项目声明至少 ${minimum} 条用例，当前 ${count} 条；数量不替代需求覆盖检查`] : [];
    },
  },
  {
    id: "T20",
    severity: SEVERITY.warning,
    desc: "用例缺少异常场景覆盖",
    check: ({ content }) => {
      const tcCount = (content.match(/TC-\d+/g) || []).length;
      const hasException = content.includes("异常") || content.includes("失败") || content.includes("错误") || content.includes("拒绝") || content.includes("非法") || content.includes("无效");
      return !hasException && tcCount >= 3 ? ["缺少异常场景用例（边界/非法输入/权限拒绝）"] : [];
    },
  },
];

const RULE_TABLE = {
  playwright: PLAYWRIGHT_RULES,
  jmeter: JMETER_RULES,
  cases: CASES_RULES,
};

// 规则元数据（保持旧导出形状：{id, severity, desc, target}）
export const RULES = Object.entries(RULE_TABLE).flatMap(([target, rules]) =>
  rules.map((r) => ({ id: r.id, severity: r.severity, desc: r.desc, target })),
);

// ══ 审计入口 ═══════════════════════════════════
const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", ".tmp", ".cache"]);

export function audit(target, options = {}) {
  if (!existsSync(target)) {
    return { error: `路径不存在: ${target}` };
  }

  const stat = lstatSync(target);
  const findings = [];
  options = { ...options, executedChecks: [], skippedEntries: [] };

  if (stat.isSymbolicLink()) {
    options.skippedEntries.push({path:target,reason:"symbolic-link-not-followed"});
  } else if (stat.isDirectory()) {
    auditDir(target, findings, options);
  } else {
    auditFile(target, findings, options);
  }

  const result = summarize(findings);
  const complete = options.executedChecks.length > 0 && options.skippedEntries.length === 0 && options.executedChecks.every(check => check.status !== "unverified");
  return { ...result, pass: result.pass && !complete ? null : result.pass,
    level: result.pass && !complete ? "unverified" : result.level,
    validationStatus: !result.pass ? "failed" : complete ? "passed" : "unverified",
    unverifiedReason: complete ? null : "未执行适用测试规则、存在未检查条目或规则执行异常，不能据此判定通过。",
    executedChecks: options.executedChecks, skippedEntries: options.skippedEntries };
}

function auditDir(dir, findings, options) {
  for (const entry of readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    let s;
    try {
      s = lstatSync(full);
    } catch {
      options.skippedEntries.push({path:full,reason:"unreadable-entry"});
      continue;
    }
    if (s.isSymbolicLink()) {
      options.skippedEntries.push({path:full,reason:"symbolic-link-not-followed"});
    } else if (s.isDirectory()) {
      auditDir(full, findings, options);
    } else {
      auditFile(full, findings, options);
    }
  }
}

// 二进制/资源扩展名直接跳过，避免 readFileSync 崩溃或误报
const SKIP_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".svg", ".webp",
  ".xlsx", ".xls", ".docx", ".doc", ".pdf", ".zip", ".gz", ".jar", ".war",
  ".ttf", ".woff", ".woff2", ".eot", ".mp4", ".mp3", ".csv", ".jtl",
  ".json", ".lock",
]);

function auditFile(filePath, findings, options) {
  const ext = extname(filePath).toLowerCase();
  if (SKIP_EXTS.has(ext)) return;

  let content;
  try {
    content = readFileSync(filePath, "utf-8");
  } catch {
    // 无权限/编码异常的文件跳过，不让整个审计崩溃
    options.skippedEntries.push({path:filePath,reason:"unreadable-file"});
    return;
  }

  const base = filePath.split(/[\\/]/).pop();
  try {
    const kind = auditFileKind(filePath, content);
    if (kind === "playwright") {
      // Keep comments in the file, but never treat commented-out calls as evidence.
      const { comments } = parseSpec(content, filePath);
      const fragments = [];
      let offset = 0;
      for (const { start, end } of comments) {
        fragments.push(content.slice(offset, start), " ");
        offset = end;
      }
      if (offset) content = fragments.join("") + content.slice(offset);
    }
    if (kind) runRules(kind, { filePath, base, content, ...(kind === "playwright" ? { blocks: parseTestBlocks(content) } : {}) }, findings, options.executedChecks);
  } catch {
    options.skippedEntries.push({ path: filePath, reason: "unparseable-test-file" });
  }
}

// The audit and task coverage use one classifier; unrelated project files are
// not obligations, while an unreported applicable test file remains a gap.
export function auditFileKind(filePath, content) {
  const ext = extname(filePath).toLowerCase();
  if (SKIP_EXTS.has(ext)) return null;
  if (/^\.[cm]?[jt]s$/.test(ext)) return isSpecFile(filePath) && content.includes("playwright") ? "playwright" : null;
  if (ext === ".jmx" || content.includes("<jmeterTestPlan")) return "jmeter";
  return ext === ".md" && (content.includes("测试用例") || content.includes("TC-") || content.includes("| 序号 |")) ? "cases" : null;
}

function runRules(target, ctx, findings, executedChecks) {
  for (const rule of RULE_TABLE[target]) {
    try {
      const messages = rule.check(ctx) || [];
      executedChecks?.push({ id: `${rule.id}:${ctx.filePath}`, status: messages.length && ["fatal", "error"].includes(rule.severity) ? "failed" : "passed", reason: rule.desc, evidencePaths: [ctx.filePath] });
      for (const message of messages) {
        findings.push({ rule: rule.id, file: ctx.filePath, severity: rule.severity, message });
      }
    } catch {
      executedChecks?.push({ id: `${rule.id}:${ctx.filePath}`, status: "unverified", reason: "规则执行异常，未验证。", evidencePaths: [ctx.filePath] });
      // 单规则异常隔离：跳过该规则继续（规则自身缺陷不阻断整体扫描）
    }
  }
}

// ══ Playwright 块级解析 ═════════════════════════

/**
 * 块级解析 test() 调用（字符串/模板串/注释感知），区分常量占位与其他 expect 调用。
 * 精确到 test 块：T3/T4 不再受文件级计数稀释（多 describe、字符串里出现 test( 等场景不误判/漏判）
 */
export function parseTestBlocks(content) {
  const blocks = [];
  const n = content.length;
  let i = 0;
  let state = "code"; // code | line | block | squote | dquote | template


  while (i < n) {
    const ch = content[i];
    const next = content[i + 1];

    if (state === "line") {
      if (ch === "\n") state = "code";
      i++;
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") { state = "code"; i += 2; continue; }
      i++;
      continue;
    }
    if (state === "squote" || state === "dquote" || state === "template") {
      if (ch === "\\") { i += 2; continue; }
      if (
        (state === "squote" && ch === "'") ||
        (state === "dquote" && ch === '"') ||
        (state === "template" && ch === "`")
      ) {
        state = "code";
      }
      i++;
      continue;
    }

    // code 状态
    if (ch === "/" && next === "/") { state = "line"; i += 2; continue; }
    if (ch === "/" && next === "*") { state = "block"; i += 2; continue; }
    if (ch === "'") { state = "squote"; i++; continue; }
    if (ch === '"') { state = "dquote"; i++; continue; }
    if (ch === "`") { state = "template"; i++; continue; }

    // 识别 test / test.skip / test.only / test.fixme 调用（跳过 test.describe）
    if (ch === "t" && (i === 0 || !/[.\w$]/.test(content[i - 1]))) {
      const rest = content.slice(i);
      const m = rest.match(/^test(\.(skip|only|fixme|fail))?\s*\(/);
      if (m) {
        let j = i + m[0].length;
        // 解析第一个参数（测试名字符串）
        while (j < n && /\s/.test(content[j])) j++;
        let name = null;
        const q = content[j];
        if (q === "'" || q === '"' || q === "`") {
          let k = j + 1;
          let buf = "";
          while (k < n) {
            const c = content[k];
            if (c === "\\") { buf += content[k + 1] ?? ""; k += 2; continue; }
            if (c === q) break;
            buf += c;
            k++;
          }
          name = buf;
          j = k + 1;
        }
        // 括号配平扫描块体（字符串/注释感知），统计 expect( 调用
        let depth = 1;
        let k = j;
        let innerState = "code";
        let hasExpect = false;
        let hasNonConstantExpect = false;
        while (k < n && depth > 0) {
          const c = content[k];
          const nx = content[k + 1];
          if (innerState === "line") { if (c === "\n") innerState = "code"; k++; continue; }
          if (innerState === "block") { if (c === "*" && nx === "/") { innerState = "code"; k += 2; continue; } k++; continue; }
          if (innerState === "squote" || innerState === "dquote" || innerState === "template") {
            if (c === "\\") { k += 2; continue; }
            if ((innerState === "squote" && c === "'") || (innerState === "dquote" && c === '"') || (innerState === "template" && c === "`")) innerState = "code";
            k++;
            continue;
          }
          if (c === "/" && nx === "/") { innerState = "line"; k += 2; continue; }
          if (c === "/" && nx === "*") { innerState = "block"; k += 2; continue; }
          if (c === "'" ) { innerState = "squote"; k++; continue; }
          if (c === '"') { innerState = "dquote"; k++; continue; }
          if (c === "`") { innerState = "template"; k++; continue; }
          if (c === "(") {
            depth++;
            // expect( / expect.soft( / expect.poll( 计为断言（任意嵌套深度）
            const before = content.slice(Math.max(0, k - 20), k);
            const expectCall = before.match(/(^|[^A-Za-z_$])expect(?:\.(soft|poll|wrap))?\s*$/);
            if (expectCall) {
              hasExpect = true;
              const canCheckLiterals = expectCall[1] !== "." && (!expectCall[2] || expectCall[2] === "soft");
              hasNonConstantExpect ||= !canCheckLiterals || !CONSTANT_ASSERTION.test(content.slice(k, k + 256));
            }
          }
          if (c === ")") depth--;
          k++;
        }
        blocks.push({ name, hasExpect, hasNonConstantExpect, explicitlySkipped: m[2] === "skip" && name !== null, start: i });
        i = k;
        continue;
      }
    }
    i++;
  }
  return blocks;
}

// ══ JMeter 专用解析 ═════════════════════════════

/**
 * 检查 SteppingThreadGroup 属性名是否为驼峰（必须用小写空格格式）。
 * 只检查属性名（name="..." 的值），不检查 XML 标签名本身（标签名 SteppingThreadGroup 天然含大写）。
 */
export function checkSteppingThreadGroup(content) {
  const blockMatch = content.match(/<SteppingThreadGroup[\s\S]*?(?:<\/SteppingThreadGroup>|\/>)/);
  if (!blockMatch) return false;
  const block = blockMatch[0];
  // 插件正确属性名白名单（小写空格格式）
  const knownGood = [
    "Threads initial delay",
    "Start users count",
    "Start users ramp up (sec)",
    "Start users count offset",
    "Stop users count",
    "Stop users ramp up (sec)",
    "flight time",
    "Ramp Up Time Between threads",
  ];
  const attrNames = [...block.matchAll(/name="([^"]*)"/g)].map((m) => m[1]);
  for (const attr of attrNames) {
    if (knownGood.includes(attr)) continue;
    // 通用属性（guiclass/testclass/testname/enabled）与 JMeter 基础属性放行
    if (/^(gui|test)class$|^testname$|^enabled$|^TestPlan\.comments$/.test(attr)) continue;
    // 其余属性名中若含小写→大写的驼峰特征，即为违规
    if (/[a-z][a-z]*[A-Z]/.test(attr)) return true;
  }
  return false;
}

// 解析 ThreadGroup.ramp_time 的实际生效值：支持字面量与 ${__P(rampUp,默认值)} 属性化；
// 无法解析（缺失/函数引用）返回 null
function rampUpEffective(content) {
  const m = content.match(/name="ThreadGroup\.ramp_time"[^>]*>([^<]+)</);
  if (!m) return null;
  const v = m[1].trim();
  if (/^\d+$/.test(v)) return parseInt(v, 10);
  const prop = v.match(/\$\{__P\([^,]+,\s*(\d+)\s*\)\}/);
  if (prop) return parseInt(prop[1], 10);
  return null;
}

// ══ 用例文档表格解析 ════════════════════════════

// 解析 Markdown 表格，定位"预期结果/预期"列并统计为空的用例行
function countEmptyExpectedCells(content) {
  const lines = content.split("\n").map((l) => l.trim());
  let headerIdx = -1;
  let expectCol = -1;

  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("|")) continue;
    const cells = splitTableRow(lines[i]);
    const idx = cells.findIndex((c) => /预期结果|预期输出|^预期$/.test(c.trim()));
    if (idx >= 0 && lines[i + 1] && /^\|[\s:|-]+\|?$/.test(lines[i + 1])) {
      headerIdx = i;
      expectCol = idx;
      break;
    }
  }
  if (headerIdx < 0) return 0;

  let empty = 0;
  for (let i = headerIdx + 2; i < lines.length; i++) {
    if (!lines[i].startsWith("|")) {
      if (lines[i] === "") break;
      continue;
    }
    const cells = splitTableRow(lines[i]);
    if (!cells.some((c) => c.trim() !== "")) continue; // 空行跳过
    if (!cells[0]?.trim().startsWith("TC-") && !/^\d+$/.test(cells[0]?.trim() || "")) continue; // 只统计用例行
    const expect = cells[expectCol]?.trim();
    if (!expect || expect === "-" || expect === "无") empty++;
  }
  return empty;
}

function countCaseDataRows(content) {
  const lines = content.split("\n").map((l) => l.trim());
  let count = 0;
  for (const l of lines) {
    if (!l.startsWith("|")) continue;
    const cells = splitTableRow(l);
    if (cells.length === 0) continue;
    if (cells[0]?.trim().startsWith("TC-")) count++;
  }
  return count;
}

function splitTableRow(line) {
  return line
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

// ══ 汇总 ═══════════════════════════════════════
function summarize(findings) {
  const bySeverity = { fatal: 0, error: 0, warning: 0, info: 0 };
  const byRule = {};
  for (const f of findings) {
    bySeverity[f.severity]++;
    byRule[f.rule] = (byRule[f.rule] || 0) + 1;
  }

  return {
    total: findings.length,
    bySeverity,
    byRule,
    findings,
    pass: bySeverity.fatal === 0 && bySeverity.error === 0,
    level: bySeverity.fatal > 0 ? "red" : bySeverity.error > 0 ? "yellow" : bySeverity.warning > 0 ? "yellow" : "green",
  };
}

// ══ 自动修复（对标 kit safe-fix / ui fix）══════
// Only parse plausible specs, and never load the project's code or execute its tests.
function parseSpec(content, file) {
  return require("@babel/parser").parse(content, {
    sourceType: /\.cjs$/i.test(file) ? "commonjs" : /\.mjs$/i.test(file) ? "module" : "unambiguous",
    plugins: /ts$/i.test(file) ? ["typescript"] : [],
  });
}

const isName = (node, name) => node?.type === "Identifier" && node.name === name;
const isMethod = (node, name) => node?.type === "MemberExpression" && !node.computed && isName(node.property, name);
const isProperty = (node, name) => node.type === "ObjectProperty" && !node.computed && isName(node.key, name) && isName(node.value, name);
const isPlaywright = source => ["@playwright/test", "playwright/test"].includes(source?.value);

function imported(body, name) {
  return body.some(node => {
    if (node.type === "ImportDeclaration" && node.importKind !== "type" && isPlaywright(node.source)) {
      return node.specifiers.some(spec => spec.importKind !== "type" && isName(spec.local, name)
        && (isName(spec.imported, name) || (name === "test" && spec.type === "ImportDefaultSpecifier")));
    }
    if (node.type !== "VariableDeclaration" || node.kind !== "const") return false;
    return node.declarations.some(({ id, init }) => id.type === "ObjectPattern" && id.properties.some(prop => isProperty(prop, name))
      && init?.type === "CallExpression" && isName(init.callee, "require") && isPlaywright(init.arguments[0]));
  });
}

// Restrict edits to standalone Playwright calls. Do not descend into arbitrary
// functions, control flow, shadowed fixtures, assertion arguments or comments.
function* specCases(body) {
  for (const node of body) {
    const call = node.expression;
    if (call?.type !== "CallExpression") continue;
    const fn = call.arguments.at(-1);
    if (!["ArrowFunctionExpression", "FunctionExpression"].includes(fn?.type)) continue;
    if (isName(call.callee, "test") && call.arguments.length >= 2) {
      yield { title: call.arguments[0], fn };
    } else if (isMethod(call.callee, "describe") && isName(call.callee.object, "test") && !fn.params.length
      && fn.body.type === "BlockStatement" && !fn.body.body.some(item => item.type.endsWith("Declaration"))) {
      yield* specCases(fn.body.body);
    }
  }
}

function awaited(statement) {
  const value = statement?.expression;
  return value?.type === "AwaitExpression" && value.argument.type === "CallExpression" ? value.argument : null;
}

function followsWithVisibilityCheck(next) {
  const check = awaited(next)?.callee;
  if (!isMethod(check, "toBeVisible") || !isName(check.object.callee, "expect")) return false;
  const locator = check.object.arguments[0]?.callee;
  return isMethod(locator, "locator") && isName(locator.object, "page");
}

function navigation(literal) {
  if (literal?.type !== "StringLiteral") return null;
  const match = literal.value.match(/^(https?:\/\/[^/?#]+)(.*)$/i);
  if (!match || match[2].startsWith("//") || /[\\\s]/.test(literal.value)) return null;
  let url;
  try { url = new URL(literal.value); } catch { return null; }
  if (url.username || url.password || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return null;
  const suffix = match[2].startsWith("/") ? match[2] : "/" + match[2];
  return { literal, origin: url.origin, suffix };
}

function planEdits(tree, source) {
  const body = tree.program.body;
  if (!imported(body, "test")) return null;
  const edits = [];
  const navigations = [];
  const hasExpect = imported(body, "expect");
  let cases = 0;
  for (const { title, fn } of specCases(body)) {
    cases++;
    if (title.type === "StringLiteral" && title.value && title.value.length < 30
      && !GOOD_TITLE.test(title.value) && !/^B\d+/.test(title.value)) {
      edits.push({ start: title.start + 1, end: title.start + 1, text: "should ", rule: "F6", desc: "仅规范化用例标题" });
    }
    const fixture = fn.params[0];
    if (fn.body.type !== "BlockStatement" || fixture?.type !== "ObjectPattern" || !fixture.properties.some(p => isProperty(p, "page"))) continue;
    const statements = fn.body.body;
    for (const [index, statement] of statements.entries()) {
      const call = awaited(statement);
      if (!isName(call?.callee?.object, "page")) continue;
      if (isMethod(call.callee, "goto")) {
        const nav = navigation(call.arguments[0]);
        if (nav) navigations.push(nav);
      }
      if (hasExpect && isMethod(call.callee, "waitForTimeout") && call.arguments.length === 1
        && call.arguments[0].type === "NumericLiteral" && followsWithVisibilityCheck(statements[index + 1])
        && !/\/\*|\/\//.test(source.slice(statement.start, statement.end))) {
        edits.push({ start: statement.start, end: statement.end, text: "", rule: "F3", desc: "由下一条可见性断言自动等待" });
      }
    }
  }
  // Modifiers such as test.only still need auditing even when no edit is safe.
  if (!cases && !parseTestBlocks(source).length) return null;
  // Multiple origins can represent different services. Never merge them into one host.
  if (new Set(navigations.map(item => item.origin)).size === 1) {
    for (const { literal, suffix } of navigations) {
      edits.push({ start: literal.start, end: literal.end, text: 'new URL(' + JSON.stringify(suffix) + ', process.env.BASE_URL).href',
        rule: "F4", desc: "保留导航路径、参数与片段，运行前需设置 BASE_URL" });
    }
  }
  return edits.sort((a, b) => b.start - a.start);
}

export function autoFix(filePath) {
  const unchanged = { changed: false, eligible: false, fixes: [] };
  try {
    const bytes = readFileSync(filePath);
    const source = bytes.toString("utf8");
    unchanged.content = source;
    unchanged.sourceHash = createHash("sha256").update(bytes).digest("hex");
    if (auditFileKind(filePath, source) !== "playwright") return unchanged;
    if (!bytes.equals(Buffer.from(source))) return { ...unchanged, error: "测试文件不是有效的 UTF-8" };
    const edits = planEdits(parseSpec(source, filePath), source);
    if (!edits) return unchanged;
    let content = source;
    for (const { start, end, text } of edits) content = content.slice(0, start) + text + content.slice(end);
    if (content !== source) {
      const next = planEdits(parseSpec(content, filePath), content);
      if (!next || next.length) return { ...unchanged, error: "修复结果未通过二次检查，已保留原文件" };
    }
    const fixes = edits.map(({ rule, desc }) => ({ rule, desc }));
    return { ...unchanged, content, eligible: true, changed: content !== source, fixes };
  } catch (error) {
    return { ...unchanged, error: "无法安全解析或读取测试文件：" + error.message };
  }
}

export function prepareFix(collected) {
  const files = [], pendingWrites = [], details = [];
  const skippedEntries = [...collected.skippedEntries];
  for (const file of collected.files) {
    const result = autoFix(file);
    if (result.error) skippedEntries.push({ path: file, reason: result.error });
    if (!result.eligible) continue;
    files.push(file);
    if (result.changed) {
      pendingWrites.push({ target: file, content: result.content, beforeHash: result.sourceHash });
      details.push({ file, fixes: result.fixes });
    }
  }
  return { files, pendingWrites, details, skippedEntries };
}

// Verify even when no edit is possible. A second fix must not silently turn a
// remaining violation into a successful receipt just because the plan is empty.
export function recheckFix(files, pendingWrites) {
  const expected = new Map(pendingWrites.map(w => [w.target, w.content]));
  const result = { pass: true, fatal: 0, error: 0, warning: 0, failures: [] };
  for (const file of files) {
    try {
      if (expected.has(file) && readFileSync(file, "utf8") !== expected.get(file)) throw new Error("写入结果与预览不一致");
      const check = audit(file);
      for (const key of ["fatal", "error", "warning"]) result[key] += check.bySeverity?.[key] ?? 0;
      if (check.pass !== true) {
        const blockers = check.findings?.filter(f => ["fatal", "error"].includes(f.severity)).map(f => f.rule);
        result.failures.push({ file, reason: check.error || check.unverifiedReason || [...new Set(blockers)].join(", ") });
      }
    } catch (error) {
      result.failures.push({ file, reason: error.message });
    }
  }
  result.pass = files.length > 0 && !result.failures.length;
  return result;
}
