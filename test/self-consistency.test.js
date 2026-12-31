/**
 * 自一致性测试 — 生成物必须通过自家审计与校验器（防"生成→审计"闭环自卡）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { generateJmeterScript } from "../lib/jmeter-generator.js";
import { generatePlaywrightScript } from "../lib/playwright-generator.js";
import { generateE2eScaffold } from "../lib/e2e-generator.js";
import { audit, checkSteppingThreadGroup, parseTestBlocks } from "../lib/test-audit.js";
import { HANDLERS } from "../mcp/tools/handlers.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TMP = join(process.cwd(), ".tmp-selfcheck");

const SAMPLE_CONTRACT = {
  kind: "wl-api-contract",
  schemaVersion: 1,
  protocolVersion: "1.0",
  resource: { contractId: "self-001", module: "order", entity: "Order&Co", permissionPrefix: "order" },
  operations: {
    page: { method: "POST", externalPath: "/order/queryPage", permission: "order_query_page" },
    create: { method: "POST", externalPath: "/order/save", permission: "order_save" },
    remove: { method: "DELETE", externalPath: "/order/deleteById/{id}", permission: "order_delete_by_id" },
    detail: { method: "GET", externalPath: "/order/getById/{id}", permission: "order_get_by_id" },
  },
  models: {
    createRequest: [{ name: "orderNo", description: "订单号", required: true, type: "string" }],
  },
  transport: { successCode: 2000, pagination: { defaultSize: 10, maxSize: 200 } },
};

const SAMPLE_PAGE_SPEC = {
  page: "订单列表",
  mode: "LIST",
  dir: "/views/order/list",
  query: [{ name: "orderNo", label: "订单号", type: "input" }],
  columns: [{ name: "orderNo", label: "订单号", type: "text" }],
  toolbar: [{ label: "新增", color: "primary", action: "openModal" }],
  operations: [{ label: "编辑", action: "edit" }, { label: "删除", action: "delete" }],
  formSections: [{ name: "basic", label: "基本信息", fields: [{ name: "orderNo", required: true }] }],
};

test("自一致性: 生成的 jmx 通过自家 audit（T1-T20）", () => {
  mkdirSync(TMP, { recursive: true });
  const contract = join(TMP, "contract.json");
  writeFileSync(contract, JSON.stringify(SAMPLE_CONTRACT));
  const jmxPath = join(TMP, "perf-test.jmx");
  try {
    const jmx = generateJmeterScript(contract, { threads: 50 });
    writeFileSync(jmxPath, jmx);
    const result = audit(jmxPath);
    assert.equal(result.error, undefined);
    assert.equal(
      result.pass,
      true,
      `生成的 jmx 应通过自审计，实际: ${JSON.stringify(result.findings.map((f) => f.rule + ":" + f.message))}`,
    );
    // 关键规则逐条确认
    assert.ok(jmx.includes("<CSVDataSet"), "应含 CSV 参数化（T13）");
    assert.ok(jmx.includes("DurationAssertion"), "应含响应时间断言（T16）");
    assert.ok(jmx.includes("${__P(threads,"), "线程数应属性化，-Jthreads 才能生效");
  } finally {
    rmSync(TMP, { recursive: true, force: true });
  }
});

test("自一致性: 生成的 jmx 通过 wls_test_jmeter_validate", () => {
  mkdirSync(TMP, { recursive: true });
  const contract = join(TMP, "contract.json");
  writeFileSync(contract, JSON.stringify(SAMPLE_CONTRACT));
  const jmxPath = join(TMP, "perf-test.jmx");
  try {
    writeFileSync(jmxPath, generateJmeterScript(contract, {}));
    const result = HANDLERS.wls_test_jmeter_validate({ jmxPath });
    assert.equal(result.valid, true, `issues: ${JSON.stringify(result.issues)}`);
  } finally {
    rmSync(TMP, { recursive: true, force: true });
  }
});

test("自一致性: 从契约生成的 Playwright 脚本通过自家 audit", () => {
  mkdirSync(TMP, { recursive: true });
  const contract = join(TMP, "contract.json");
  writeFileSync(contract, JSON.stringify(SAMPLE_CONTRACT));
  const specPath = join(TMP, "auto-test.spec.js");
  try {
    writeFileSync(specPath, generatePlaywrightScript(contract, { baseUrl: "http://localhost:8080" }));
    const result = audit(specPath);
    assert.equal(result.error, undefined);
    assert.equal(
      result.pass,
      true,
      `生成的 spec 应通过自审计: ${JSON.stringify(result.findings.map((f) => f.rule + ":" + f.message))}`,
    );
  } finally {
    rmSync(TMP, { recursive: true, force: true });
  }
});

test("自一致性: 从 page-spec 生成的 Playwright 脚本通过自家 audit", () => {
  mkdirSync(TMP, { recursive: true });
  const spec = join(TMP, "page-spec.json");
  writeFileSync(spec, JSON.stringify(SAMPLE_PAGE_SPEC));
  const specPath = join(TMP, "auto-test.spec.js");
  try {
    writeFileSync(specPath, generatePlaywrightScript(spec, { baseUrl: "http://localhost:8080" }));
    const result = audit(specPath);
    assert.equal(result.pass, true, `: ${JSON.stringify(result.findings.map((f) => f.rule + ":" + f.message))}`);
  } finally {
    rmSync(TMP, { recursive: true, force: true });
  }
});

test("自一致性: 生成的 E2E 脚手架整体通过自家 audit", () => {
  mkdirSync(TMP, { recursive: true });
  const spec = join(TMP, "page-spec.json");
  writeFileSync(spec, JSON.stringify(SAMPLE_PAGE_SPEC));
  const outDir = join(TMP, "e2e");
  try {
    generateE2eScaffold(spec, { outputDir: outDir, baseUrl: "http://localhost:8080" });
    assert.ok(existsSync(join(outDir, "playwright.config.js")));
    const quarantine = join(outDir, "tests", "quarantine.spec.js");
    const quarantineSource = readFileSync(quarantine, "utf-8");
    assert.doesNotMatch(quarantineSource, /expect\(true\)/);
    // 审计整个脚手架目录（spec 文件按 Playwright 规则审计）
    const result = audit(outDir);
    assert.equal(
      result.pass,
      true,
      `E2E 脚手架应通过自审计: ${JSON.stringify(result.findings.map((f) => f.rule + ":" + f.message))}`,
    );
    writeFileSync(quarantine, quarantineSource.replace('test.skip("B1', 'test("B1'));
    assert.ok(audit(quarantine).findings.some((finding) => finding.rule === "T3"));
  } finally {
    rmSync(TMP, { recursive: true, force: true });
  }
});

test("T8 回归: 正确的 SteppingThreadGroup（小写空格属性名）不误报", () => {
  const good = `<jmeterTestPlan><hashTree><SteppingThreadGroup guiclass="SteppingThreadGroupGui" testclass="SteppingThreadGroup" testname="阶梯加压"><stringProp name="Threads initial delay">0</stringProp><stringProp name="Start users count">10</stringProp><stringProp name="Start users ramp up (sec)">10</stringProp><stringProp name="flight time">60</stringProp></SteppingThreadGroup></hashTree></jmeterTestPlan>`;
  assert.equal(checkSteppingThreadGroup(good), false, "正确属性名不应被判驼峰违规");
});

test("T8 回归: 驼峰属性名仍能检出", () => {
  const bad = `<jmeterTestPlan><hashTree><SteppingThreadGroup guiclass="SteppingThreadGroupGui" testclass="SteppingThreadGroup"><stringProp name="threadsStartCount">10</stringProp></SteppingThreadGroup></hashTree></jmeterTestPlan>`;
  assert.equal(checkSteppingThreadGroup(bad), true, "threadsStartCount 是驼峰，应检出");
});

test("T11 回归: 预期结果列全空能检出", () => {
  const md = `# 测试用例\n\n| 序号 | 名称 | 优先级 | 预期结果 |\n|---|---|---|---|\n| TC-001 | 新增 | P0 |  |\n| TC-002 | 删除 | P0 |  |\n| TC-003 | 查询 | P0 |  |\n| TC-004 | 编辑 | P0 |  |\n`;
  mkdirSync(TMP, { recursive: true });
  const p = join(TMP, "cases.md");
  writeFileSync(p, md);
  try {
    const result = audit(p);
    assert.ok(result.findings.some((f) => f.rule === "T11"), "预期结果全空应触发 T11");
  } finally {
    rmSync(TMP, { recursive: true, force: true });
  }
});

test("XML 转义: 实体名含特殊字符生成合法 jmx", () => {
  mkdirSync(TMP, { recursive: true });
  const contract = join(TMP, "contract.json");
  writeFileSync(contract, JSON.stringify(SAMPLE_CONTRACT)); // entity 含 &
  const jmxPath = join(TMP, "perf-test.jmx");
  try {
    const jmx = generateJmeterScript(contract, {});
    assert.ok(!jmx.includes("Order&Co"), "实体名 & 必须转义");
    assert.ok(jmx.includes("Order&amp;Co"));
  } finally {
    rmSync(TMP, { recursive: true, force: true });
  }
});

// ── v0.7.0: T3/T4 块级精确解析回归 ──

test("T3 块级: 多 test 但 expect 集中在一个块 → 精确指出缺断言的块", () => {
  const content = `import { test, expect } from "@playwright/test";
test("验证A", async ({ page }) => {
  await expect(page.locator("a")).toBeVisible();
  await expect(page.locator("b")).toBeVisible();
});
test("验证B", async ({ page }) => {
  await page.click("button"); // 无断言
});`;
  const blocks = parseTestBlocks(content);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].hasExpect, true);
  assert.equal(blocks[1].hasExpect, false, "旧文件级计数 2 test vs 2 expect 会漏判，块级应抓到 B 无断言");
});

test("T3 块级: 字符串/注释中的 test( 字样不计数", () => {
  const content = `import { test, expect } from "@playwright/test";
// 这里注释了一个 test("假用例", ...)
const help = '如何写 test("示例") 呢';
test("验证真用例", async ({ page }) => {
  await expect(page.locator("a")).toBeVisible();
});`;
  const blocks = parseTestBlocks(content);
  assert.equal(blocks.length, 1, "注释和字符串里的 test( 不应被解析为用例");
  assert.equal(blocks[0].name, "验证真用例");
});

test("T4 块级: test.skip/only 识别且模板串名解析", () => {
  const content = `import { test } from "@playwright/test";
test.skip("验证跳过", () => {});
test.only(\`验证模板名\${id}\`, () => {});`;
  const blocks = parseTestBlocks(content);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].name, "验证跳过");
  assert.ok(blocks[1].name.includes("验证模板名"));
});

test("T3 块级: audit 端到端 — expect.soft 也计为断言", () => {
  const content = `import { test, expect } from "@playwright/test";\ntest("验证软断言", async ({ page }) => {\n  await expect.soft(page.locator("a")).toBeVisible();\n});`;
  const blocks = parseTestBlocks(content);
  assert.equal(blocks[0].hasExpect, true);
});

// ── v0.8.0: T21-T25 E2E 工程级规则 ──

function auditSnippet(name, content) {
  mkdirSync(TMP, { recursive: true });
  const p = join(TMP, name);
  writeFileSync(p, content);
  try {
    return audit(p);
  } finally {
    rmSync(TMP, { recursive: true, force: true });
  }
}

const PW_HEAD = `import { test, expect } from "@playwright/test";\ntest.beforeEach(() => {});\ntest.afterEach(() => {});\n`;

test("T3: 只有常量占位断言的测试块阻止审计通过", () => {
  const result = auditSnippet("assertions.spec.js", PW_HEAD + `
test("验证库存", () => { expect(true).toBe(true); });
test("验证批次", () => { expect.soft('fixed').not.toBe('other'); });
test("验证缺货", () => { expect(0).toBeFalsy(); });
`);
  assert.equal(result.pass, false);
  assert.match(result.findings.find((finding) => finding.rule === "T3").message, /3\/3.*常量占位断言/);
});

test("T3: 动态断言不会被字面量预期值或源码中的注释误判", () => {
  const result = auditSnippet("assertions.spec.js", PW_HEAD + `
test("验证库存", async ({ page }) => {
  // expect(true).toBe(true);
  await expect(page.getByText("available")).toBeVisible();
});
test("验证批次", () => {
  expect(true).toBe(record.active);
  expect(record.quantity).toBe(0);
});
`);
  assert.equal(result.pass, true);
  assert.equal(result.findings.some((finding) => finding.rule === "T3"), false);
});

test("T21: test.only 被检出", () => {
  const r = auditSnippet("x.spec.js", PW_HEAD + `test.only("验证a", async ({ page }) => {\n  await expect(page.locator("a")).toBeVisible();\n});\n`);
  assert.ok(r.findings.some((f) => f.rule === "T21"));
});

test("T22: 写入 spec 缺安全标记被检出", () => {
  const content = PW_HEAD + `import { RunLedger } from "./ledger.js";\ntest("新增数据落库", async ({ page }) => {\n  const ledger = new RunLedger();\n  await expect(page.locator("a")).toBeVisible();\n});\n`;
  const r = auditSnippet("round2-write.spec.js", content);
  const t22 = r.findings.find((f) => f.rule === "T22");
  assert.ok(t22, "应触发 T22");
  assert.ok(t22.message.includes("requireWriteApproval"));
});

test("T23: Bearer 前缀截断被检出（fatal）", () => {
  const content = PW_HEAD + `test("验证清理", async ({ page }) => {\n  const token = auth.substring(7);\n  await expect(page.locator("a")).toBeVisible();\n});\n`;
  const r = auditSnippet("cleanup2.spec.js", content);
  const t23 = r.findings.find((f) => f.rule === "T23");
  assert.ok(t23, "应触发 T23");
  assert.equal(t23.severity, "fatal");
});

test("T24: 隔离 spec 声明漂移两个方向都被检出", () => {
  // 有未 skip 的 B 组
  const bad1 = PW_HEAD + `test("B1 下达流程", async ({ page }) => {\n  await expect(page.locator("a")).toBeVisible();\n});\n`;
  const r1 = auditSnippet("quarantine.spec.js", bad1);
  assert.ok(r1.findings.some((f) => f.rule === "T24" && f.message.includes("未 skip")));
  // 缺 skip 声明
  const bad2 = PW_HEAD + `test("验证普通", async ({ page }) => {\n  await expect(page.locator("a")).toBeVisible();\n});\n`;
  const r2 = auditSnippet("quarantine.spec.js", bad2);
  assert.ok(r2.findings.some((f) => f.rule === "T24" && f.message.includes("漂移")));
});

test("T25: ui-contract spec 缺 page.route 被检出", () => {
  const content = PW_HEAD + `test("验证新增请求", async ({ page }) => {\n  await expect(page.locator("a")).toBeVisible();\n});\n`;
  const r = auditSnippet("ui-contract.spec.js", content);
  assert.ok(r.findings.some((f) => f.rule === "T25"));
});

test("Playwright 审计只认真实注册和真实匹配器，允许别名及 Promise 断言", () => {
  const head = `import { test as spec, expect as check } from "@playwright/test";
    spec.beforeAll(prepare);
    spec.afterEach(cleanup);
    const docs = "test.only('fake', fn); page.waitForTimeout(3000)";
  `;
  const good = auditSnippet("alias.spec.ts", head + `
    spec('should load', async () => { await check(fetchState()).resolves.not.toBeNull() });
  `);
  assert.equal(good.total, 0, JSON.stringify(good.findings));
  const bad = auditSnippet("alias.spec.ts", head + `
    spec.only('should load', async () => {
      await page.waitForTimeout(3000);
      const matcher = check(page.locator('h1'));
      const fake = "expect(value).toBeTruthy()";
    });
  `);
  assert.deepEqual(bad.findings.map(f => f.rule), ["T3", "T12", "T21"]);
});
