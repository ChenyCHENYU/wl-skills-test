/**
 * e2e-generator.js — 深度 E2E 工程脚手架生成器（v0.8.0）
 *
 * 固化 wl-ui-produce（炼钢生产平台 32 页面）e2e 的全部工程化模式：
 *
 * 工程骨架（7 project 编排，config 加载即校验）:
 *   auth-setup → round1-readonly → round1-detail → ui-contract → round2-write → quarantine → cleanup
 *
 * 1. 用例归属清单（fixtures/suites.js）+ 加载期强校验:
 *    未归类/重复归属/清单有但文件缺失/test.only/隔离声明漂移/写入安全标记缺失/Bearer 截断 → fail
 * 2. 显式路由映射（routes.json）优先于 dir 推导，双向一致性校验（missing/extra 即失败）
 * 3. 登录态双模式: 默认人工登录（兼容验证码/SSO/MFA），配置账号时自动填表
 * 4. round1 深度用例: 列头渲染/搜索收敛/重置恢复/字典翻译（A 组），证据附件 attach
 * 5. ui-contract: page.route 拦截写请求，验证端点+payload 契约而不落库（任何环境可跑）
 * 6. quarantine: 高风险流程（共享状态/无可靠逆操作）显式隔离 + 声明强校验
 * 7. round2 受控写入: UI 级（含 test-fill 钩子）/API 级双模式，账本+零污染
 *
 * 生成物通过本包 audit() 自审计（T1-T25，见 test/self-consistency.test.js）。
 */

import { mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { consumeContract } from "./contract-consumer.js";

/**
 * 生成 E2E 工程脚手架
 * @param {string} contractPath — page-spec / 契约 / page-spec 目录 / manifest JSON（{pages,routes}）
 * @param {object} options — { outputDir, baseUrl, apiPrefix, writeConfirm, routes }
 * @returns {{ pageName: string, files: string[], pages: Array, warnings: string[] }}
 */
export function generateE2eScaffold(contractPath, options = {}) {
  const ctx = collectPages(contractPath, options.routes, options.validateInputPath, options._readFiles);
  const outputDir = options.outputDir || "./e2e";
  const baseUrl = options.baseUrl || "http://localhost:8080";
  const apiPrefix = options.apiPrefix || defaultApiPrefix(ctx);
  const writeConfirm = options.writeConfirm || "WL_E2E_SIT_CONFIRM";
  // UI 适配层（v0.10.0）：element-plus（默认）/ steel（AG Grid + steel-list-panel，wl-ui-produce 形态）/ ant-design
  // 非法取值直接报错（旧实现静默回退 element-plus，生成物在目标组件库上跑不通才发现）
  const ui = options.ui || "element-plus";
  const customSelectors = options.selectors && typeof options.selectors === "object" ? options.selectors : null;
  const KNOWN_UI = ["element-plus", "steel", "ant-design"];
  if (!customSelectors && !KNOWN_UI.includes(ui)) {
    throw new Error(`未知 UI 适配 "${ui}"（可选: ${KNOWN_UI.join(" / ")}，或通过 options.selectors 注入自定义适配层）`);
  }
  // 工位页模板（查看/录入态 + 进阶查询回填 + save/submit 两段式，全 page.route 拦截零污染）
  const workstation = options.workstation === true || ctx.workstation === true;

  const pageName = ctx.pages.length === 1 ? ctx.pages[0].name : `${ctx.pages.length} 个页面`;
  const primary = ctx.pages[0] || { name: "被测系统", pageId: "PAGE", route: "/" };

  const planned = [];
  const warnings = [...(ctx.warnings || [])];
  const api = transportFacts(ctx.summary);
  const { page, create, remove } = api.operations;
  const apiFactsReady = ["GET", "POST"].includes(page?.method) && create?.method === "POST"
    && ["POST", "DELETE"].includes(remove?.method) && !!cleanupPlaceholder(remove.path, api.primaryKey)
    && !/[{}]/.test(page.path + create.path) && new Set([page.path, create.path, remove.path]).size === 3;
  if (!apiFactsReady) warnings.push("API 事实未决：保留 UI/只读场景。ROUND2 保持跳过，请声明查询、新增和按单条主键限定的删除接口（例如 /remove/{id}）。");
  const derivedCount = ctx.pages.filter((p) => p.routeSource === "derived").length;
  if (derivedCount > 0) {
    warnings.push(
      `${derivedCount} 个页面路由为 dir 推导（未命中 routes.json/spec.route），请在 fixtures/pages.js 核对（routeSource: "derived"）`,
    );
  }
  const write = (rel, content) => planned.push({ rel, content });

  const uiFields = ctx.uiFormFields || [];
  const hasPageSpecColumns = ctx.pages.some((p) => (p.columns || []).length > 0);

  write("support/selectors.js", tplSelectors(ui, customSelectors));
  write("support/environment.js", tplEnvironment(baseUrl, apiPrefix, writeConfirm, api));
  write("support/network-monitor.js", tplNetworkMonitor());
  write("support/run-ledger.js", tplRunLedger());
  write("support/api-probe.js", tplApiProbe());
  write("support/cleanup.js", tplCleanup());
  write("fixtures/pages.js", tplPagesFixture(ctx.pages, ctx.sourceType));
  write("fixtures/suites.js", tplSuites(hasPageSpecColumns, workstation));
  write("playwright.config.js", tplPlaywrightConfig());
  write("package.json", tplPackageJson());
  write("tests/auth-setup.spec.js", tplAuthSetup());
  write("tests/round1-readonly.spec.js", tplRound1(ui));
  if (hasPageSpecColumns) {
    write("tests/round1-detail.spec.js", tplRound1Detail());
  }
  write("tests/ui-contract.spec.js", tplUiContract());
  if (workstation) {
    write("tests/workstation.spec.js", tplWorkstation(primary));
  }
  if (uiFields.length > 0) {
    write("tests/round2-write.spec.js", withApiReadiness(tplRound2UI(primary, apiPrefix, ctx, uiFields, ctx.testFill), apiFactsReady));
  } else {
    write("tests/round2-write.spec.js", withApiReadiness(tplRound2API(primary, apiPrefix, ctx), apiFactsReady));
  }
  write("tests/quarantine.spec.js", tplQuarantine());
  write("tests/cleanup.spec.js", tplCleanupSpec());
  write("README.md", tplReadme(pageName, writeConfirm, uiFields.length > 0, ctx.pages.length, derivedCount, ui, workstation));

  for (const { rel } of planned) options.checkOutputFile?.(join(outputDir, rel));
  for (const { rel, content } of planned) {
    const full = join(outputDir, rel);
    if (options.writeOutputFile) options.writeOutputFile(full, content);
    else {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, "utf-8");
    }
  }
  return { pageName, files: planned.map(({ rel }) => rel), pages: ctx.pages, warnings };
}

function withApiReadiness(script, ready) {
  if (ready) return script;
  return '// API 事实未决：请提供 page-spec.apiContract 后重新生成；写入环境开关不能绕过此边界。\n' +
    script.replace("test.describe(", "test.describe.skip(");
}

// ── 页面收集（单文件 / 目录 / manifest / 路由映射）────
function collectPages(contractPath, routesPath, validateInputPath, _readFiles) {
  let stat;
  try {
    stat = statSync(contractPath);
  } catch (e) {
    throw new Error(`无法读取契约路径 ${contractPath}: ${e.message}`);
  }
  const ctx = { pages: [], uiFormFields: [], summary: null, sourceType: null, testFill: false, warnings: [] };

  function pageWithApi(data, file) {
    const entry = toPageEntry(data);
    if (data.apiContract) {
      const reference = typeof data.apiContract === "string" ? data.apiContract : data.apiContract.path;
      if (typeof reference !== "string" || !reference) throw new Error("缺少 apiContract.path");
      const [relative, contractId] = reference.split("#");
      const result = consumeContract(resolve(dirname(file), relative), { validateInputPath, _readFiles, contractId: data.apiContract.contractId || contractId || data.contractId });
      if (!["wl-api-contract", "bd-contract"].includes(result.type)) throw new Error("apiContract 必须引用 API 契约");
      entry.api = transportFacts(result.summary);
    }
    return entry;
  }
  let routes = null;

  if (stat.isDirectory()) {
    // 批量模式：递归扫描 page-spec.json；自动探测 routes.json / routes.*.json
    const specs = [];
    walkDir(contractPath, (f) => {
      if (f.endsWith("page-spec.json") || f.endsWith(".page-spec.json")) specs.push(f);
      const base = f.split(/[\\/]/).pop();
      if (/^routes(\.[^.]+)?\.json$/.test(base)) {
        try {
          _readFiles?.add(f);
          routes = { ...routes, ...JSON.parse(readFileSync(f, "utf-8")) };
        } catch (e) {
          // 无效 routes JSON 记入警告（此前静默丢弃，用户不知道哪个文件没生效）
          ctx.warnings.push(`路由映射文件解析失败已忽略: ${f}（${e.message}）`);
        }
      }
    }, validateInputPath);
    for (const spec of specs) {
      try {
        _readFiles?.add(spec);
        const data = JSON.parse(readFileSync(spec, "utf-8"));
        if (data.page && (data.mode || data.dir)) ctx.pages.push(pageWithApi(data, spec));
        // 合并全部 spec 的表单必填字段（首个 spec 无 formSections 时返回 []，
        // 旧实现 first-wins 会永久屏蔽后续 spec 的字段，批量模式生成错误的 round2 形态）
        for (const f of extractUiFields(data)) {
          if (!ctx.uiFormFields.some((x) => (x.name || "") === (f.name || ""))) ctx.uiFormFields.push(f);
        }
        if (data.features?.testFill) ctx.testFill = true;
        if (data.features?.workstation || data.mode === "WORKSTATION") ctx.workstation = true;
      } catch (e) {
        ctx.warnings.push(`page-spec 解析失败已跳过: ${spec}（${e.message}）`);
      }
    }
    if (ctx.pages.length === 0) throw new Error(`目录 ${contractPath} 下未找到有效的 page-spec.json`);
    ctx.sourceType = "page-spec-batch";
  } else {
    const raw = readFileSync(contractPath, "utf-8");
    let data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      throw new Error(`JSON 解析失败: ${e.message}`);
    }
    if (Array.isArray(data.pages) && data.pages.length > 0 && data.pages[0].page) {
      // manifest 模式：{ pages: [...], routes: { pageId: route } }
      for (const p of data.pages) ctx.pages.push(pageWithApi(p, contractPath));
      if (data.routes && typeof data.routes === "object") routes = data.routes;
      // manifest 的表单字段跨页面合并（旧实现只读 pages[0]）
      for (const p of data.pages) {
        for (const f of extractUiFields(p)) {
          if (!ctx.uiFormFields.some((x) => (x.name || "") === (f.name || ""))) ctx.uiFormFields.push(f);
        }
        if (p.features?.testFill) ctx.testFill = true;
      }
      ctx.sourceType = "page-spec-batch";
    } else {
      const result = consumeContract(contractPath, { validateInputPath, _readFiles });
      const s = result.summary;
      ctx.summary = s;
      ctx.sourceType = result.type;
      if (result.type === "page-spec") {
        const data2 = JSON.parse(raw);
        ctx.pages.push(toPageEntry(data2));
        ctx.uiFormFields = extractUiFields(data2);
        ctx.testFill = data2.features?.testFill === true;
        ctx.workstation = data2.features?.workstation === true || data2.mode === "WORKSTATION";
      } else {
        ctx.pages.push({ pageId: "", name: s.entity || "业务实体", route: "/", writable: true, routeSource: "spec" });
      }
    }
  }

  // 显式 routes 参数优先于自动探测；显式来源做严格双向校验（用户意图），
  // 自动合并来源对多余映射降级为警告（陈旧的 routes.dev.json 不再一刀切阻断生成）
  if (routesPath && existsSync(routesPath)) {
    routes = JSON.parse(readFileSync(routesPath, "utf-8"));
    applyRoutes(ctx.pages, routes, { strict: true, warnings: ctx.warnings });
  } else if (routes) {
    applyRoutes(ctx.pages, routes, { strict: false, warnings: ctx.warnings });
  }
  if (ctx.summary) ctx.pages[0].api = transportFacts(ctx.summary);
  return ctx;
}

// Also embedded in the generated ledger. Only one ID may select the record.
function cleanupPlaceholder(path, primaryKey) {
  const match = /^\/[^{}?#\\\s]*(?:\/|\?([\w-]+)=)\{([\w-]+)\}$/.exec(path);
  const allowed = ["id", "pkId", primaryKey].filter(Boolean);
  if (!match || (match[1] && !allowed.includes(match[1])) || !allowed.includes(match[2])) return null;
  return match[2];
}

function safeEndpoint(path, primaryKey) {
  return typeof path === "string" && /^\/(?!\/)/.test(path) && !/[#\\]|\.\.|:\/\//.test(path)
    && (!path.includes("?") || !!cleanupPlaceholder(path, primaryKey));
}

// 不把连接档案和凭据写入测试工程。
function transportFacts(summary = null) {
  if (summary?.apiFactsStatus === "review-only") throw new Error(summary.reviewReason);
  const transport = summary?.transport || {};
  const envelope = transport.responseEnvelope || {};
  const page = transport.paginationConfig || {};
  const fields = Array.isArray(summary?.fields) ? summary.fields : summary?.fields?.createRequest || [];
  const primary = fields.find(f => f.primaryKey === true || f.isPrimaryKey === true || f.isId === true)?.name;
  const key = transport.primaryKey || transport.idField || summary?.primaryKey || primary;
  const primaryKey = typeof key === "string" ? key : key?.name || "";
  const operations = {};
  if (summary?.apiFactsStatus === "resolved") {
    for (const {key, method, externalPath} of summary.operations || []) {
      if (safeEndpoint(externalPath, primaryKey)) operations[key] = { method, path: externalPath };
    }
  }
  return {
    operations, primaryKey,
    required: fields.filter(f => f.required || f.requiredOnCreate).map(f => f.name).filter(Boolean),
    success: transport.successCode ?? envelope.successCode ?? 2000,
    code: envelope.codeField || "code", message: envelope.messageField || "message", data: envelope.dataField || "data",
    current: page.requestCurrent || "current", size: page.requestSize || "size",
    limit: Math.min(100, Number(transport.maxSize) || 100),
    records: page.responseRecords || page.recordsPath || "records", total: page.responseTotal || page.totalPath || "total",
  };
}

// 路由优先级: spec.route > routes.json[pageId] > dir 推导；映射与清单双向一致性校验
function applyRoutes(pages, routes, { strict = true, warnings = [] } = {}) {
  const pageIds = new Set(pages.filter((p) => p.pageId).map((p) => p.pageId));
  const needMap = pages.filter((p) => p.routeSource !== "spec" && p.pageId).map((p) => p.pageId);
  const missing = needMap.filter((id) => routes[id] === undefined);
  const extra = Object.keys(routes).filter((k) => !pageIds.has(k));
  if (missing.length > 0) {
    throw new Error(`routes.json 与页面清单不一致（双向校验失败）:\n  缺少映射: ${missing.join(", ")}`);
  }
  if (extra.length > 0) {
    if (strict) {
      throw new Error(`routes.json 与页面清单不一致（双向校验失败）:\n  多余映射: ${extra.join(", ")}`);
    }
    warnings.push(`路由映射含未知页面已忽略: ${extra.join(", ")}（来源为自动合并的多份 routes 文件，请清理过期映射）`);
    for (const k of extra) delete routes[k];
  }
  for (const p of pages) {
    if (p.routeSource !== "spec" && p.pageId && routes[p.pageId]) {
      p.route = routes[p.pageId];
      p.routeSource = "map";
    }
  }
}

function walkDir(dir, cb, validateInputPath) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    validateInputPath?.(full);
    const st = statSync(full);
    if (st.isDirectory()) walkDir(full, cb, validateInputPath);
    else cb(full);
  }
}

function toPageEntry(data) {
  const explicit = typeof data.route === "string" && data.route.length > 0;
  const derived = deriveRouteFromDir(data.dir);
  const toolbar = data.toolbar || [];
  const ops = data.operations || [];
  const writable = toolbar.some((b) => /新增|修改|删除|添加|创建|保存/.test(b.label || "")) || ops.length > 0;
  const labelMap = {};
  for (const q of data.query || []) if (q.name) labelMap[q.name] = q.label || q.name;
  for (const c of data.columns || []) if (c.name) labelMap[c.name] = c.label || c.name;
  return {
    pageId: data.pageId || data.page || "",
    name: data.page || "",
    route: explicit ? data.route : derived,
    routeSource: explicit ? "spec" : "derived",
    writable,
    query: (data.query || []).slice(0, 3).map((q) => ({ name: q.name || q.field || "", label: q.label || labelMap[q.name] || q.name || "" })),
    columns: (data.columns || []).slice(0, 8).map((c) => ({
      name: c.name || c.field || "",
      label: c.label || labelMap[c.name] || c.name || "",
      dict: Boolean(c.dict || c.dictCode),
    })),
    // 子表页签（DETAIL_TABS 页面的 subTables，round1-detail 逐页签校验）
    tabs: (data.subTables || []).slice(0, 4).map((t) => ({ title: t.title || t.label || t.name || t.key || "", key: t.key || t.name || "" })),
  };
}

function deriveRouteFromDir(dir) {
  if (!dir) return "/";
  // Windows 反斜杠归一（"src\views\x" 推导出 "/src\views\x" 的脏路由）
  const normalized = String(dir).replace(/\\/g, "/");
  if (normalized.startsWith("/")) return normalized;
  const idx = normalized.indexOf("/views/");
  if (idx > -1) return normalized.slice(idx + "/views".length) || "/";
  return `/${normalized}`;
}

// UI round2 表单必填字段（label 优先，用于 placeholder 定位）
function extractUiFields(data) {
  const fields = [];
  const labelMap = {};
  for (const q of data.query || []) if (q.name) labelMap[q.name] = q.label || q.name;
  for (const c of data.columns || []) if (c.name) labelMap[c.name] = c.label || c.name;
  for (const s of data.formSections || []) {
    for (const f of s.fields || []) {
      if (f.required) {
        fields.push({ name: f.name || f.field, label: f.label || labelMap[f.name || f.field] || f.name || f.field });
      }
    }
  }
  return fields;
}

function defaultApiPrefix(ctx) {
  const path = ctx.summary?.operations?.[0]?.externalPath || "";
  const m = path.match(/^(\/[^/]+)/);
  return m ? m[1] : "/api";
}

// ── 模板：选择器适配层（v0.10.0）─────────────────
// customSelectors: 调用方注入的自定义适配层（options.selectors），合并进 ADAPTERS 后按 ui 名取用——
// 第四个组件库不再需要改生成器代码
function tplSelectors(ui, customSelectors) {
  const customBlock = customSelectors
    ? `\n// 自定义适配层（由 options.selectors 注入）
ADAPTERS[${JSON.stringify(ui)}] = { ...ADAPTERS[${JSON.stringify(ui)}], ...${JSON.stringify(customSelectors, null, 2)} };
`
    : "";
  return `/**
 * selectors.js — 组件库选择器适配层（集中管理，换组件库只改这一个文件）
 *
 * 当前适配: ${ui}
 * 可通过环境变量 E2E_UI 运行时切换（element-plus / steel / ant-design${customSelectors ? " / " + ui : ""}）。
 * steel = AG Grid + steel-list-panel 自研组件（wl-ui-produce 炼钢平台形态）。
 */
const UI = process.env.E2E_UI || "${ui}";

const ADAPTERS = {
  "element-plus": {
    gridWait: ".el-table, .el-empty, .el-tabs",
    row: ".el-table__body-wrapper tr",
    empty: ".el-empty",
    headerCells: ".el-table__header th",
    dialog: ".el-dialog:visible",
    dialogConfirm: '.el-button--primary, button:has-text("确定"), button:has-text("保存")',
    toolbar: "",
    queryForm: ".el-form-item, .el-row, form",
    toolbarButton: ".el-button, button",
    messageBoxConfirm: ".el-message-box__btns .el-button--primary",
    colCell: null, // el-table 按表头 label 定位（见 round1-detail 的 cellText）
  },
  steel: {
    gridWait: ".steel-list-panel__table .ag-root-wrapper, .ag-root-wrapper, .el-empty, .el-tabs",
    row: ".steel-list-panel__table .ag-row, .ag-row",
    empty: ".ag-overlay-no-rows-center, .ag-no-rows, .el-empty",
    headerCells: ".ag-header-cell-text, .el-table__header th",
    dialog: ".jh-dialog:visible, .el-dialog:visible",
    dialogConfirm: '.el-button--primary, button:has-text("确定"), button:has-text("保存")',
    toolbar: ".steel-list-panel__actions",
    queryForm: ".el-form-item, .el-row, form",
    toolbarButton: ".el-button, button",
    messageBoxConfirm: ".el-message-box__btns .el-button--primary",
    colCell: (col) => '.ag-row[row-index="0"] [col-id="' + col + '"]',
  },
  "ant-design": {
    gridWait: ".ant-table, .ant-empty",
    row: ".ant-table-tbody tr",
    empty: ".ant-empty",
    headerCells: ".ant-table-thead th",
    dialog: ".ant-modal:visible",
    dialogConfirm: '.ant-btn-primary, button:has-text("确定"), button:has-text("保存")',
    toolbar: "",
    queryForm: ".ant-form-item, form",
    toolbarButton: ".ant-btn, button",
    messageBoxConfirm: ".ant-modal-confirm-btns .ant-btn-primary",
    colCell: null,
  },
};
${customBlock}
const WORKSTATION = {
  commandCard: ".steel-workstation__command-card, .workstation-command, form",
  actions: ".steel-workstation__actions",
  actualForm: ".steel-workstation__actual-form, .workstation-actual-form",
  advanced: ".steel-workstation__advanced",
};

export const sel = { ...ADAPTERS[UI] || ADAPTERS["element-plus"], workstation: WORKSTATION };
`;
}

// ── 模板：工位页（查看/录入态 + 进阶查询回填 + save/submit 两段式，全拦截零污染）──
function tplWorkstation(primary) {
  return `/**
 * 工位页契约测试 — ${primary.name}（源自 wl-ui-produce SteelWorkstationPage 模式）
 *
 * 工位页特殊形态（非标准 CRUD）：
 * 1. 初始"查看"态（operationMode=view），实绩表单禁用
 * 2. 进阶查询从已下达计划选炉次回填（此处拦截 plan 查询返回模拟行，确定性验证回填逻辑）
 * 3. 保存调 save（DRAFT）/ 提交调 submit（确认弹窗）——全部 page.route 拦截，不落库零污染
 *
 * 覆盖: W1 打开+查看态禁用 / W2 进阶查询回填 / W3 新增后可编辑 / W4 save 契约 / W5 submit 契约
 */
import { test, expect } from "@playwright/test";
import { sel } from "../support/selectors.js";
import { assertAuthenticated, isBusinessApi } from "../support/environment.js";
import { monitorPage, mockResult, matches } from "../support/network-monitor.js";

const PAGE_ROUTE = ${JSON.stringify(primary.route)};

let monitor;
function successEnvelope(message, data = {}) {
  return mockResult(monitor.api, data);
}

async function waitForWorkstation(page, timeout = 30_000) {
  await page.waitForSelector(sel.workstation.commandCard + ", " + sel.gridWait, { timeout });
  await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
}

async function clickAction(page, label) {
  const toolbar = page.locator(sel.workstation.actions + (sel.toolbar ? ", " + sel.toolbar : "")).first();
  const parent = await toolbar.count() ? toolbar : page;
  const btn = parent.getByRole("button", {name: label}).first();
  await expect(btn, "工位工具栏按钮 " + label + " 应可见").toBeVisible({ timeout: 10_000 });
  await btn.click();
}

test.describe("工位页契约 — ${primary.name}", () => {
  test.beforeEach(async ({ page }) => {
    monitor = await monitorPage(page, { api: ${JSON.stringify(primary.api || null)} });
    await page.goto(PAGE_ROUTE, { waitUntil: "domcontentloaded" });
    await assertAuthenticated(page);
    await waitForWorkstation(page);
  });

  test.afterEach(async ({ page }, testInfo) => {
    if (monitor) await monitor.assertClean("工位", testInfo, false);
    await page.context().clearCookies();
  });

  test("W1 验证工位页打开与查看态表单禁用", async ({ page }) => {
    const inputs = page.locator(sel.workstation.actualForm).locator("input");
    const total = await inputs.count();
    expect(total, "未发现工位实绩输入框").toBeGreaterThan(0);
    if (total > 0) {
      const disabled = await page.locator(sel.workstation.actualForm).locator("input[disabled]").count();
      expect(disabled, "查看态实绩区输入应全部禁用").toBe(total);
    }
  });

  test("W2 验证进阶查询选计划后炉号回填", async ({ page }) => {
    test.setTimeout(90_000);
    // 拦截计划查询返回一行模拟数据（确定性验证回填逻辑，不依赖 SIT 种子）
    await page.route("**/queryPage*", (route) =>
      route.fulfill(successEnvelope("模拟", { records: [{ plan_no: "MOCK-PLAN-01", heat_no: "MOCK-HEAT-01" }], total: 1 })),
    );
    await page.route("**/getByHeat*", (route) => route.fulfill(successEnvelope()));

    await clickAction(page, /进阶查询|高级查询/);
    const advanced = page.locator(sel.workstation.advanced + " " + sel.row.split(",")[0]).first();
    const visible = await advanced.waitFor({ state: "visible", timeout: 15_000 }).then(() => true, () => false);
    if (!visible) {
      test.skip(true, "进阶面板为项目自定义结构，请按实际改写定位器");
    }
    await advanced.click();

    // 回填断言：顶部查询区炉号输入框非空
    const heatInput = page.locator(sel.workstation.commandCard).locator("input").first();
    await expect
      .poll(async () => (await heatInput.count()) > 0 ? await heatInput.inputValue() : "", { timeout: 10_000 })
      .not.toBe("");
  });

  test("W3 验证新增后实绩表单可编辑", async ({ page }) => {
    await page.route("**/getByHeat*", (route) => route.fulfill(successEnvelope()));
    await clickAction(page, /新增|新建/);
    const enabled = await page.locator(sel.workstation.actualForm).locator("input:not([disabled])").count();
    expect(enabled, "录入态实绩区应存在可编辑输入").toBeGreaterThan(0);
  });

  async function assertAction(page, action, heat) {
    const submit = action === "submit";
    const op = monitor.api.operations[action] || (!submit && monitor.api.operations.create);
    const attempts = [];
    await page.route("**/getByHeat*", route => route.fulfill(successEnvelope()));
    await page.locator(sel.workstation.commandCard).locator("input").first().fill(heat);
    await clickAction(page, /新增|新建/);
    await page.route("**/*", route => {
      const req = route.request();
      const expected = op ? matches(req, op) : req.method() === "POST" && isBusinessApi(req.url()) &&
        new URL(req.url()).pathname.endsWith("/" + action);
      if (!expected) return route.fallback();
      attempts.push(req);
      if (attempts.length !== 1 || !["POST", "PUT", "PATCH"].includes(req.method())) {
        return monitor.block(route, "工位提交方法或次数错误");
      }
      return route.fulfill(successEnvelope());
    });
    await clickAction(page, submit ? /提交/ : /保存/);
    if (submit) {
      const confirm = page.locator(sel.messageBoxConfirm).first();
      if (await confirm.waitFor({state:"visible",timeout:5000}).then(() => true, () => false)) await confirm.click();
    }
    await expect.poll(() => attempts.length, {timeout:10000}).toBeGreaterThan(0);
    await page.waitForLoadState("networkidle", {timeout:10000});
    expect(attempts).toHaveLength(1);
    const body = attempts[0].postDataJSON();
    expect(body && typeof body === "object" && !Array.isArray(body) && Object.values(body).includes(heat), "请求应携带准确炉号").toBeTruthy();
    if (!op) test.skip(true, "已模拟交互，请提供工位写入端点契约后验证");
  }

  test("W4 验证保存契约（拦截 save，断言炉号）", async ({ page }) => {
    await assertAction(page, "save", "E2E-HEAT-0001");
    expect(monitor.observedCount).toBeGreaterThan(0);
  });

  test("W5 验证提交契约（拦截 submit + 确认弹窗）", async ({ page }) => {
    await assertAction(page, "submit", "E2E-HEAT-0002");
    expect(monitor.observedCount).toBeGreaterThan(0);
  });
});
`;
}

// ── 模板：环境与门禁 ─────────────────────────────
function tplEnvironment(baseUrl, apiPrefix, writeConfirm, contract) {
  return `/**
 * environment.js — E2E 环境配置与安全门禁
 *
 * 环境变量:
 *   E2E_BASE_URL / E2E_API_BASE / E2E_API_PREFIX / E2E_TOKEN / E2E_SUCCESS_CODE
 *   E2E_ENABLE_WRITE=1 + E2E_WRITE_CONFIRM + E2E_ALLOWED_WRITE_HOSTS（写入门禁）
 *
 * 登录态双模式（auth-setup project）:
 *   - 人工模式（默认，兼容验证码/SSO/MFA）: 直接运行，在弹出的浏览器中人工完成登录
 *   - 自动模式: 设置 E2E_LOGIN_USER / E2E_LOGIN_PASSWORD 后自动填表
 *   E2E_LOGIN_URL / E2E_LOGIN_PATH / E2E_LOGIN_USER_SELECTOR / E2E_LOGIN_PASSWORD_SELECTOR 可覆盖
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const AUTH_FILE = path.resolve(__dirname, "../.auth/user.json");
export const E2E_BASE_URL = process.env.E2E_BASE_URL || ${JSON.stringify(baseUrl)};
export const E2E_API_BASE = process.env.E2E_API_BASE || E2E_BASE_URL;
export const E2E_API_PREFIX = process.env.E2E_API_PREFIX || ${JSON.stringify(apiPrefix)};
export const API = ${JSON.stringify(contract)};
export const successCode = (api = API) => Number(process.env.E2E_SUCCESS_CODE ?? api.success);
export const SUCCESS_CODE = successCode();
export const WRITE_CONFIRM = ${JSON.stringify(writeConfirm)};
export const endpoint = (path) => new URL(E2E_API_BASE.replace(/\\/$/, "") + path);
export const E2E_LOGIN_PATH_DEFAULT = "/login";
export const MANUAL_LOGIN_TIMEOUT_MS = Number(process.env.E2E_MANUAL_LOGIN_TIMEOUT_MS || 240000);

export function requireStoredAuth() {
  if (!fs.existsSync(AUTH_FILE)) {
    throw new Error(
      "缺少登录态 " + AUTH_FILE + "。请先执行 npm run e2e:auth（人工或自动模式），或手动放置 .auth/user.json。",
    );
  }
}

export function requireWriteApproval() {
  if (process.env.E2E_ENABLE_WRITE !== "1") {
    throw new Error("写入套件会写入并清理测试环境数据。确认目标环境后显式设置 E2E_ENABLE_WRITE=1。默认禁止写入。");
  }
  if (process.env.E2E_WRITE_CONFIRM !== WRITE_CONFIRM) {
    throw new Error("写入套件还必须显式设置 E2E_WRITE_CONFIRM=" + WRITE_CONFIRM + "，防止误触。");
  }
  const url = new URL(E2E_API_BASE);
  const allowedHosts = (process.env.E2E_ALLOWED_WRITE_HOSTS || "localhost,127.0.0.1")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!allowedHosts.includes(url.hostname)) {
    throw new Error("写入目标 " + url.hostname + " 不在 E2E_ALLOWED_WRITE_HOSTS 白名单中。");
  }
}

export async function assertAuthenticated(page) {
  const current = page.url().toLowerCase();
  if (/login|oauth/.test(current)) {
    throw new Error("登录态失效（当前在登录页），禁止把跳转登录页当成通过。请重新生成登录态。");
  }
}

export function isBusinessApi(url) {
  const target = new URL(url);
  return target.origin === new URL(E2E_API_BASE).origin && (target.pathname.startsWith(E2E_API_PREFIX + "/") ||
    Object.values(API.operations).some(op => endpoint(op.path).pathname === target.pathname));
}

/**
 * 从页面业务请求中捕获完整 Authorization 头（禁止截断 Bearer 前缀——真实系统可能用小写 bearer）
 */
export function captureAuthorizationHeader(page) {
  let authorization = "";
  page.on("request", (request) => {
    if (authorization || !isBusinessApi(request.url())) return;
    const header = request.headers()["authorization"]?.trim() || "";
    if (/^bearer\\s+\\S+$/i.test(header)) authorization = header;
  });
  return () => authorization;
}
`;
}

// ── 模板：网络监控（含证据附件）──────────────────
function tplNetworkMonitor() {
  return String.raw`import { API, endpoint, isBusinessApi, successCode } from "./environment.js";

const unsafePath = /\/(?:save|create|add|update(?:ById)?|delete(?:ById)?|remove|submit|confirm|release|cancel|batch|import)(?:\/|$)/i;
const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);

export function matches(req, op) {
  if (!op || op.method !== req.method()) return false;
  const target = new URL(req.url());
  const expected = endpoint(op.path);
  return target.origin === expected.origin && target.pathname === expected.pathname;
}

export function mockResult(api, data) {
  return { status: 200, contentType: "application/json",
    body: JSON.stringify({ [api.code]: successCode(api), [api.message]: "模拟成功", [api.data]: data }) };
}

// 在导航前安装。上下文拦截也覆盖弹窗首次导航，Playwright 配置中禁用 Service Worker。
export async function monitorPage(page, entry = {}) {
  const api = entry.api || API;
  const reads = ["page", "list", "detail", "query", "search"].map(key => api.operations[key]).filter(Boolean);
  const failures = [], observed = [], pending = new Set(), inflight = new Set();
  const fail = (source, message) => failures.push({source, message});
  const business = req => isBusinessApi(req.url()) || Object.values(api.operations).some(op => matches(req, op));
  const block = async (route, reason) => {
    const req = route.request();
    fail("request", reason + ": " + req.method() + " " + new URL(req.url()).pathname);
    return route.abort("blockedbyclient");
  };
  await page.context().route("**/*", async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === "OPTIONS") return route.continue();
    const read = reads.some(op => matches(req, op));
    const mutation = ["create", "update", "remove", "submit"].some(key => matches(req, api.operations[key]));
    if (mutation || (!read && (!safeMethods.has(req.method()) || unsafePath.test(path)))) {
      return block(route, "只读套件观察到写请求，已在发送前阻止");
    }
    if (req.method() === "POST") {
      // 307/308 会重放请求体，禁止查询请求重定向到写端点。
      try {
        const response = await route.fetch({maxRedirects: 0});
        if (response.status() >= 300 && response.status() < 400) return block(route, "拒绝转发查询重定向");
        return route.fulfill({response});
      } catch (error) {
        return block(route, "查询失败 " + error.message);
      }
    }
    return route.continue();
  });
  page.on("console", event => {
    if (event.type() === "error" && !/favicon|DevTools failed to load source map/.test(event.text())) fail("console", event.text());
  });
  page.on("pageerror", error => fail("page", error.message));
  page.on("request", req => { if (business(req)) inflight.add(req); });
  page.on("requestfailed", req => {
    if (inflight.delete(req)) fail("request", "业务请求失败 " + new URL(req.url()).pathname);
  });
  page.on("response", response => {
    const req = response.request();
    if (!business(req)) return;
    inflight.delete(req);
    const check = (async () => {
      const status = response.status();
      const body = await response.json().catch(() => null);
      const code = body?.[api.code];
      const target = new URL(req.url());
      observed.push({ method: req.method(), url: target.origin + target.pathname, httpStatus: status, code,
        message: body?.[api.message], expected: matches(req, api.operations.page) });
      if (status < 200 || status >= 300 || code == null || code === "" || Number(code) !== successCode(api)) {
        fail("response", req.method() + " " + target.pathname + " HTTP=" + status + " code=" + String(code ?? "缺失"));
      }
    })().catch(error => fail("response", error.message));
    pending.add(check);
    check.finally(() => pending.delete(check));
  });
  return {
    api, block, observed,
    get failed() { return failures.length > 0; },
    get observedCount() { return observed.length; },
    async assertClean(label, testInfo, requireResponse = true) {
      await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
      if (pending.size) {
        let timer;
        try {
          await Promise.race([Promise.all([...pending]), new Promise(resolve => { timer = setTimeout(resolve, 3000); })]);
        } finally { clearTimeout(timer); }
      }
      if (pending.size || inflight.size) fail("request", "仍有业务请求或响应未完成");
      if (requireResponse && !observed.length) fail("response", label + " 未观察到任何业务接口响应");
      if (requireResponse && api.operations.page && !observed.some(item => item.expected)) fail("response", "未观察到契约列表接口 " + api.operations.page.path);
      const attach = (name, rows) => testInfo?.attach?.(name, {
        body: Buffer.from(JSON.stringify(rows, null, 2)), contentType: "application/json",
      });
      await attach("e2e-business-responses.json", observed);
      if (failures.length) {
        await attach("e2e-failures.json", failures);
        throw new Error(failures.map(f => "[" + f.source + "] " + f.message).join("\n"));
      }
    },
  };
}
`;
}

// ── 模板：清理账本 ──────────────────────────────
function tplRunLedger() {
  return `/**
 * run-ledger.js — 测试数据清理账本
 *
 * 安全约束（源自 wl-ui-produce 实战）：
 * 1. 每次写入必须登记：真实业务主键 + 清理动作
 * 2. 业务键必须包含本次 runId —— 禁止把共享业务数据写入清理账本
 * 3. 清理请求必须携带本条记录的真实主键 —— 拒绝扩大范围的清理
 * 4. 清理路径必须是相对路径（禁止 .. 和 ://）
 * 5. 原子落盘（tmp + rename），失败可按账本恢复清理
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { API, E2E_API_BASE } from "./environment.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LEDGER_DIR = path.resolve(__dirname, "../reports/ledgers");

function assertCleanupDescriptor(cleanup) {
  if (!cleanup.path.startsWith("/") || cleanup.path.includes("..") || cleanup.path.includes("://")) {
    throw new Error("清理路径必须是当前网关下的相对路径: " + cleanup.path);
  }
  if (cleanup.method !== "DELETE" && cleanup.method !== "POST") {
    throw new Error("不允许的清理方法: " + String(cleanup.method));
  }
}

${cleanupPlaceholder}

export function cleanupFor(recordId) {
  if (typeof recordId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(recordId)) throw new Error("无效清理主键");
  const remove = API.operations.remove;
  assertCleanupDescriptor(remove);
  const placeholder = cleanupPlaceholder(remove.path, API.primaryKey);
  if (!placeholder) throw new Error("删除路径未限定单条主键");
  return {method: remove.method, path: remove.path.replace("{" + placeholder + "}", recordId)};
}

function assertCleanupOwnsRecord(cleanup, recordId) {
  if (JSON.stringify(cleanup) !== JSON.stringify(cleanupFor(recordId))) throw new Error("清理请求与本条主键或契约不一致");
}

const restore = Symbol("validated ledger");

function createRunId() {
  const explicit = process.env.E2E_RUN_ID?.trim();
  if (explicit) {
    if (!/^TS[A-Z0-9_-]{4,40}$/.test(explicit)) {
      throw new Error("E2E_RUN_ID 必须以 TS 开头，且只含 4-40 位大写字母/数字/下划线/短横线。");
    }
    return explicit;
  }
  const ts = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  return "TS" + ts + "-" + crypto.randomBytes(2).toString("hex").toUpperCase();
}

export class RunLedger {
  constructor(runId = createRunId(), mode, data) {
    if (!/^TS[A-Z0-9_-]{4,40}$/.test(runId)) throw new Error("非法账本编号");
    if (mode === restore) {
      this.filePath = data.filePath;
      this.document = data.document;
      return;
    }
    fs.mkdirSync(LEDGER_DIR, { recursive: true });
    this.filePath = path.join(LEDGER_DIR, "ledger-" + runId + ".json");
    if (fs.existsSync(this.filePath)) {
      throw new Error("runId 已存在账本，禁止覆盖: " + this.filePath + "。请更换 E2E_RUN_ID。");
    }
    this.document = {
      schemaVersion: 3,
      runId,
      targetApiBase: E2E_API_BASE,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: "running",
      entries: [],
    };
    this.persist();
  }

  static load(filePath) {
    const absolute = fs.realpathSync(filePath);
    const relative = path.relative(LEDGER_DIR, absolute);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error("只允许加载 " + LEDGER_DIR + " 内的账本: " + absolute);
    }
    const document = JSON.parse(fs.readFileSync(absolute, "utf-8"));
    if (document.schemaVersion !== 3 || !Array.isArray(document.entries) || !document.entries.length || path.basename(absolute) !== "ledger-" + document.runId + ".json") {
      throw new Error("账本缺少可验证的写入归属，请人工核对旧记录: " + absolute);
    }
    if (document.targetApiBase !== E2E_API_BASE) {
      throw new Error("账本目标环境与当前 API 基址不一致，拒绝跨环境清理。");
    }
    for (const entry of document.entries) {
      if (!entry.entryId || !entry.recordId || !entry.businessKey) {
        throw new Error("账本包含缺少身份字段的记录: " + absolute);
      }
      if (entry.owned !== true || entry.businessKey !== "AT_" + document.runId) {
        throw new Error("账本业务键不属于本次 runId，拒绝加载清理。");
      }
      assertCleanupDescriptor(entry.cleanup);
      assertCleanupOwnsRecord(entry.cleanup, entry.recordId);
    }
    return new RunLedger(document.runId, restore, { filePath: absolute, document });
  }

  get runId() {
    return this.document.runId;
  }

  beginWrite() {
    const entry = {
      pageId: "ROUND2", entryId: crypto.randomUUID(), createdAt: new Date().toISOString(),
      businessKey: "AT_" + this.runId, operation: API.operations.create,
      cleanupStatus: "unverified", owned: false,
    };
    this.document.entries.push(entry);
    this.persist();
    return entry;
  }

  confirmOwner(entry, recordId, markerField) {
    if (!entry.businessKey.includes(this.runId) || entry.businessKey !== "AT_" + this.runId) throw new Error("业务键与当前运行不符");
    const cleanup = cleanupFor(recordId);
    assertCleanupOwnsRecord(cleanup, recordId);
    Object.assign(entry, {recordId, cleanup, markerField, owned: true, cleanupStatus: "pending"});
    this.persist();
  }

  markDone(entryId) {
    this.#update(entryId, "done");
  }

  markFailed(entryId, error) {
    this.#update(entryId, "failed", error instanceof Error ? error.message : String(error));
  }

  getPending() {
    return this.document.entries.filter((e) => e.cleanupStatus !== "done");
  }

  summary() {
    const total = this.document.entries.length;
    const done = this.document.entries.filter((e) => e.cleanupStatus === "done").length;
    return { total, done, pending: total - done, runId: this.runId, filePath: this.filePath };
  }

  #update(entryId, status, error) {
    const entry = this.document.entries.find((e) => e.entryId === entryId);
    if (!entry) throw new Error("账本记录不存在: " + entryId);
    entry.cleanupStatus = status;
    entry.cleanupError = error;
    this.persist();
  }

  persist() {
    this.document.updatedAt = new Date().toISOString();
    const pending = this.document.entries.some((e) => e.cleanupStatus !== "done");
    const failed = this.document.entries.some((e) => e.cleanupStatus === "failed");
    const unknown = this.document.entries.some(e => !e.owned);
    this.document.status = unknown ? "unverified" : failed ? "cleanup-failed" : pending || !this.document.entries.length ? "running" : "clean";
    const tmp = this.filePath + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.document, null, 2), "utf8");
    fs.renameSync(tmp, this.filePath);
  }
}
`;
}

// ── 模板：API 探针 / 清理编排 ───────────────────
function tplApiProbe() {
  return String.raw`import { API, endpoint, SUCCESS_CODE } from "./environment.js";

export async function parseEnvelope(response) {
  const body = await response.json().catch(() => null);
  const message = body?.[API.message];
  if (!response.ok() || body?.[API.code] !== SUCCESS_CODE ||
    /失败|已存在|重复|回滚|异常|already exists|duplicate|rollback|failed/i.test(String(message || ""))) {
    throw new Error("API 失败: HTTP " + response.status() + " code=" + String(body?.[API.code]) + " message=" + String(message || "-"));
  }
  return body;
}

export async function apiRequest(request, token, op, data) {
  if (!token?.trim()) throw new Error("缺少 E2E_TOKEN 或页面 Authorization");
  const auth = /^bearer\s+/i.test(token) ? token : "Bearer " + token;
  const url = endpoint(op.path);
  const query = op.method === "GET" ? data : op.query;
  for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, value);
  const response = await request.fetch(url.href, { method: op.method, maxRedirects: 0,
    headers: { Authorization: auth, "Content-Type": "application/json" },
    ...(op.method !== "GET" && data !== undefined ? {data} : {}) });
  return parseEnvelope(response);
}

function at(body, field) {
  const path = field.split(".");
  const root = path[0] === API.data || Object.hasOwn(body, path[0]) ? body : body[API.data];
  return path.reduce((obj, key) => obj?.[key], root);
}

export function idOf(record) {
  let id = record;
  if (record && typeof record === "object") {
    const fields = API.primaryKey ? [API.primaryKey] : ["id", "pkId", "uuid"].filter(key => Object.hasOwn(record, key));
    if (fields.length !== 1) throw new Error("无法唯一判定主键字段，请补充契约");
    id = record[fields[0]];
  }
  if (!(typeof id === "string" || Number.isSafeInteger(id)) || !/^[a-zA-Z0-9_-]+$/.test(String(id))) throw new Error("缺少有效业务主键");
  return String(id);
}

// 不能用第一页未查到证明删除。缺少完整分页证据时终止，不猜测存量。
export async function readRecords(request, token) {
  const rows = new Map();
  let total;
  for (let page = 1; page <= 100; page++) {
    const body = await apiRequest(request, token, API.operations.page, {[API.current]:page, [API.size]:API.limit});
    const records = at(body, API.records), count = at(body, API.total);
    if (!Array.isArray(records) || !Number.isSafeInteger(count) || count < 0 || (total !== undefined && total !== count)) {
      throw new Error("列表结构或总数不可靠，不能确认记录归属");
    }
    total = count;
    for (const row of records) {
      const id = idOf(row);
      if (!row || typeof row !== "object" || Array.isArray(row) || rows.has(id)) throw new Error("非法行或分页主键重复");
      rows.set(id, row);
    }
    if (rows.size === total) return rows;
    if (!records.length || rows.size > total) break;
  }
  throw new Error("未获得完整分页证据，无法核对主键");
}
`;
}

function tplCleanup() {
  return String.raw`import { apiRequest, readRecords, idOf } from "./api-probe.js";
import { cleanupFor } from "./run-ledger.js";
import { API, requireWriteApproval } from "./environment.js";

export async function confirmCreated(request, token, ledger, entry, before, body) {
  const id = idOf(body[API.data]);
  entry.recordId = id;
  ledger.persist();
  if (before.has(id)) throw new Error("新增返回存量主键，禁止清理 " + id);
  const rows = await readRecords(request, token);
  const row = rows.get(id);
  const marker = row && Object.keys(row).find(key => row[key] === entry.businessKey);
  if (!marker || [...before.values()].some(old => old[marker] === entry.businessKey)) {
    throw new Error("未读回本轮业务标记和主键，无法确认归属 " + id);
  }
  ledger.confirmOwner(entry, id, marker);
}

export async function cleanupLedger(request, token, ledger) {
  requireWriteApproval();
  const errors = [];
  for (const entry of [...ledger.getPending()].reverse()) {
    try {
      const {recordId, markerField, businessKey} = entry;
      if (!entry.owned || !markerField || businessKey !== "AT_" + ledger.runId) throw new Error("记录归属待核对，禁止自动删除");
      const row = (await readRecords(request, token)).get(recordId);
      if (row) {
        if (row[markerField] !== businessKey) throw new Error("主键记录归属变化，拒绝删除");
        await apiRequest(request, token, cleanupFor(recordId));
        const after = await readRecords(request, token);
        if (after.has(recordId)) throw new Error("清理后仍存在主键 " + recordId);
      }
      ledger.markDone(entry.entryId);
    } catch (error) {
      ledger.markFailed(entry.entryId, error);
      errors.push(entry.pageId + ": " + error.message);
    }
  }
  if (errors.length) throw new Error("测试数据清理未闭环，账本保留待核对:\n" + errors.join("\n"));
}
`;
}

// ── 模板：页面清单（含路由来源标记）──────────────
function tplPagesFixture(pages, sourceType) {
  const entries = pages
    .map((p) => {
      const q = JSON.stringify(p.query || []);
      const c = JSON.stringify(p.columns || []);
      const t = JSON.stringify(p.tabs || []);
      return `  { pageId: ${JSON.stringify(String(p.pageId || ""))}, name: ${JSON.stringify(p.name)}, route: ${JSON.stringify(p.route)}, routeSource: ${JSON.stringify(p.routeSource || "spec")}, writable: ${p.writable ? "true" : "false"}, query: ${q}, columns: ${c}, tabs: ${t}, api: ${JSON.stringify(p.api || null)} },`;
    })
    .join("\n");
  return `/**
 * pages.js — 页面清单（由 wl-skills-test run-gen --type e2e 自动生成，来源: ${sourceType}）
 *
 * 路由来源（routeSource）:
 *   "spec"    — page-spec 显式 route 字段（最可信）
 *   "map"     — routes.json 映射（pageId → 真实路由，推荐，真实路由常与目录无关）
 *   "derived" — 由 dir 推导（src/views/xxx → /xxx），真实系统不一定成立，务必人工核对！
 */
export const PAGES = [
${entries}
];
`;
}

// ── 模板：用例归属清单（config 加载即强校验）──────
function tplSuites(hasDetail, hasWorkstation) {
  return `/**
 * suites.js — E2E 用例唯一归属清单 + 工程约束强校验（源自 wl-ui-produce 实战）
 *
 * 新增 *.spec.js 时必须先在这里归类；playwright.config.js 加载阶段会调用
 * assertE2ESpecCatalog()，发现以下任一问题直接 fail——防止"文件写了但从未被执行"的假闭环：
 *   1. 未归类 / 重复归属 / 清单存在但文件缺失
 *   2. test.only / describe.only（禁止只跑局部用例）
 *   3. 写入组 spec 缺安全标记（requireWriteApproval / new RunLedger / finally / cleanupLedger）
 *   4. 写入组截断 Bearer 前缀（真实 API 验证与清理将失去认证方案）
 *   5. 隔离组未声明 test.skip B 组（隔离声明漂移）
 *   6. UI 契约组未使用 page.route 拦截（禁止把真实写入误归为模拟测试）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const AUTH_SPEC = ["auth-setup.spec.js"];
export const ROUND1_CORE_SPEC = ["round1-readonly.spec.js"];
// 有 page-spec 列信息时才生成逐页深度 spec（与实际生成物联动，防"清单有但文件缺失"）
export const ROUND1_DETAIL_SPECS = [${hasDetail ? '"round1-detail.spec.js"' : ""}];
export const UI_CONTRACT_SPECS = ["ui-contract.spec.js"];
export const WORKSTATION_SPECS = [${hasWorkstation ? '"workstation.spec.js"' : ""}];
export const QUARANTINED_FLOW_SPECS = ["quarantine.spec.js"];
export const ROUND2_WRITE_SPECS = ["round2-write.spec.js"];
export const CLEANUP_SPEC = ["cleanup.spec.js"];

const OWNED_SPEC_GROUPS = [
  AUTH_SPEC,
  ROUND1_CORE_SPEC,
  ROUND1_DETAIL_SPECS,
  UI_CONTRACT_SPECS,
  WORKSTATION_SPECS,
  QUARANTINED_FLOW_SPECS,
  ROUND2_WRITE_SPECS,
  CLEANUP_SPEC,
];

export function specMatch(specs) {
  // 空清单匹配"永不"（Playwright 空 testMatch 会退化为匹配全部文件，必须显式排除）
  if (!specs || specs.length === 0) return [/\$a^/];
  return specs.map((name) => new RegExp(name.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&") + "$"));
}

export function assertE2ESpecCatalog(testDir) {
  const actual = fs
    .readdirSync(testDir)
    .filter((name) => name.endsWith(".spec.js"))
    .sort();
  const declared = OWNED_SPEC_GROUPS.flatMap((group) => [...group]);
  const duplicates = declared.filter((name, index) => declared.indexOf(name) !== index);
  const declaredSet = new Set(declared);
  const actualSet = new Set(actual);
  const unclassified = actual.filter((name) => !declaredSet.has(name));
  const missing = declared.filter((name) => !actualSet.has(name));

  if (duplicates.length || unclassified.length || missing.length) {
    throw new Error(
      [
        "E2E 用例归属清单不闭环。",
        duplicates.length ? "重复归属: " + [...new Set(duplicates)].join(", ") : "",
        unclassified.length ? "未归类: " + unclassified.join(", ") : "",
        missing.length ? "清单存在但文件缺失: " + missing.join(", ") : "",
      ]
        .filter(Boolean)
        .join("\\n"),
    );
  }

  const sourceOf = (name) => fs.readFileSync(path.join(testDir, name), "utf8");

  for (const name of actual) {
    const source = sourceOf(name);
    if (/\\btest\\.only\\s*\\(|\\btest\\.describe\\.only\\s*\\(/.test(source)) {
      throw new Error(name + " 包含 test.only，禁止提交只执行局部用例的测试文件。");
    }
  }

  for (const name of [...ROUND2_WRITE_SPECS]) {
    const source = sourceOf(name);
    const requiredSafetyMarkers = ["requireWriteApproval", "new RunLedger", "finally", "cleanupLedger"];
    const absent = requiredSafetyMarkers.filter((marker) => !source.includes(marker));
    if (absent.length) {
      throw new Error(name + " 缺少受控写入安全标记: " + absent.join(", "));
    }
    if (/\\.slice\\(\\s*["'\`]Bearer\\s+["'\`]\\.length\\s*\\)/.test(source)) {
      throw new Error(name + " 截断了 Bearer 前缀，真实 API 验证和清理请求将失去认证方案。");
    }
  }

  for (const name of QUARANTINED_FLOW_SPECS) {
    const source = sourceOf(name);
    if (/\\btest\\(\\s*["'\`]B\\d+/.test(source)) {
      throw new Error(name + " 的高风险 B 组存在未 skip 用例，禁止解除业务流隔离。");
    }
    if (!/\\btest\\.skip\\(\\s*["'\`]B\\d+/.test(source)) {
      throw new Error(name + " 未找到明确的 test.skip B 组，隔离声明可能已漂移。");
    }
  }

  for (const name of UI_CONTRACT_SPECS) {
    const source = sourceOf(name);
    if (!source.includes("page.route(")) {
      throw new Error(name + " 被归类为 UI 契约模拟，但未发现 page.route 拦截，禁止把真实写入误归为模拟测试。");
    }
  }

  // 工位页 save/submit 全部走拦截（零污染），无拦截声明的工位 spec 视为漂移
  for (const name of WORKSTATION_SPECS) {
    if (!name) continue;
    const source = sourceOf(name);
    if (!source.includes("page.route(")) {
      throw new Error(name + " 工位页测试必须 page.route 拦截 save/submit（零污染），否则应归入 round2 组。");
    }
  }
}
`;
}

// ── 模板：playwright 配置（7 project 编排）───────
function tplPlaywrightConfig() {
  return `/**
 * playwright.config.js — 7 层 project 编排（config 加载即执行归属清单强校验）
 *
 *   npm run e2e:auth        人工/自动登录生成 storageState
 *   npm run e2e             ROUND1 只读冒烟（零风险）
 *   npm run e2e:detail      ROUND1 逐页深度（搜索收敛/重置/字典翻译）
 *   npm run e2e:ui-contract UI 契约（page.route 拦截，不落库，任何环境可跑）
 *   npm run e2e:round2      ROUND2 受控写入（三重门禁，默认禁止）
 *   npm run e2e:quarantine:list  查看隔离组（默认全部 skip）
 *   npm run e2e:cleanup     按账本恢复清理
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";
import {
  AUTH_SPEC,
  ROUND1_CORE_SPEC,
  ROUND1_DETAIL_SPECS,
  UI_CONTRACT_SPECS,
  WORKSTATION_SPECS,
  QUARANTINED_FLOW_SPECS,
  ROUND2_WRITE_SPECS,
  CLEANUP_SPEC,
  specMatch,
  assertE2ESpecCatalog,
} from "./fixtures/suites.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const testDir = path.resolve(__dirname, "tests");
// 用例归属清单 + 工程约束强校验（未归类/only/安全标记缺失等 → 配置加载即 fail）
assertE2ESpecCatalog(testDir);

import { E2E_BASE_URL as baseURL } from "./support/environment.js";
const authFile = path.resolve(__dirname, ".auth/user.json");
const storedAuth = fs.existsSync(authFile) ? authFile : undefined;

const commonUse = {
  ...devices["Desktop Chrome"],
  serviceWorkers: "block",
  baseURL,
  // 无下载浏览器时可用系统 Chrome：set E2E_CHANNEL=chrome（wl-ui-produce 形态）
  channel: process.env.E2E_CHANNEL || undefined,
  // 系统 Chrome 可能继承系统代理，旁路回环地址（mock/本地服务必需）
  launchOptions: process.env.E2E_CHANNEL ? { args: ["--proxy-bypass-list=<-loopback>"] } : undefined,
  locale: "zh-CN",
  screenshot: "only-on-failure",
  // video 需要 ffmpeg 二进制（默认关闭；E2E_VIDEO=1 且已 npx playwright install ffmpeg 时启用）
  video: process.env.E2E_VIDEO === "1" ? "retain-on-failure" : undefined,
  trace: "retain-on-failure",
  actionTimeout: 20_000,
  navigationTimeout: 45_000,
};

export default defineConfig({
  testDir,
  outputDir: "./reports/artifacts",
  fullyParallel: false,
  workers: 1, // B 端业务有状态，串行执行防脏数据
  retries: process.env.CI ? 1 : 0,
  forbidOnly: !!process.env.CI,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [
    ["list"],
    ["html", { outputFolder: "./reports/html", open: "never" }],
    ["json", { outputFile: "./reports/results.json" }],
  ],
  projects: [
    { name: "auth-setup", testMatch: specMatch(AUTH_SPEC), use: { ...commonUse, storageState: undefined } },
    { name: "round1-readonly", testMatch: specMatch(ROUND1_CORE_SPEC), use: { ...commonUse, storageState: storedAuth } },
    { name: "round1-detail", testMatch: specMatch(ROUND1_DETAIL_SPECS), use: { ...commonUse, storageState: storedAuth } },
    { name: "ui-contract", testMatch: specMatch(UI_CONTRACT_SPECS), use: { ...commonUse, storageState: storedAuth } },
    { name: "workstation", testMatch: specMatch(WORKSTATION_SPECS), use: { ...commonUse, storageState: storedAuth } },
    { name: "round2-write", testMatch: specMatch(ROUND2_WRITE_SPECS), use: { ...commonUse, storageState: storedAuth } },
    { name: "quarantine", testMatch: specMatch(QUARANTINED_FLOW_SPECS), use: { ...commonUse, storageState: storedAuth } },
    { name: "cleanup", testMatch: specMatch(CLEANUP_SPEC), use: { ...commonUse, storageState: storedAuth } },
  ],
});
`;
}

// ── 模板：e2e/package.json（npm scripts 一键化）──
function tplPackageJson() {
  return JSON.stringify(
    {
      name: "e2e",
      private: true,
      type: "module",
      scripts: {
        "e2e:auth": "playwright test --project=auth-setup --headed",
        e2e: "playwright test --project=round1-readonly",
        "e2e:detail": "playwright test --project=round1-detail",
        "e2e:ui-contract": "playwright test --project=ui-contract",
        "e2e:workstation": "playwright test --project=workstation",
        "e2e:round2": "playwright test --project=round2-write",
        "e2e:round2:check": "playwright test --project=round2-write --list",
        "e2e:quarantine:list": "playwright test --project=quarantine --list",
        "e2e:cleanup": "playwright test --project=cleanup",
        "e2e:report": "playwright show-report reports/html",
      },
      devDependencies: {
        "@playwright/test": "^1.40.0",
      },
    },
    null,
    2,
  ) + "\n";
}

// ── 模板：auth-setup 登录双模式 ─────────────────
function tplAuthSetup() {
  return `/**
 * 登录态准备 — 双模式
 *
 * 人工模式（默认，兼容验证码/SSO/MFA）:
 *   npm run e2e:auth → 在弹出的浏览器中人工完成登录 → 自动保存 storageState
 * 自动模式（无验证码的系统）:
 *   set E2E_LOGIN_USER / E2E_LOGIN_PASSWORD 后 npm run e2e:auth
 */
import fs from "node:fs";
import path from "node:path";
import { test, expect } from "@playwright/test";
import {
  E2E_BASE_URL,
  E2E_LOGIN_PATH_DEFAULT,
  MANUAL_LOGIN_TIMEOUT_MS,
  AUTH_FILE,
} from "../support/environment.js";

test.describe("登录态准备", () => {
  test.beforeAll(() => {
    fs.mkdirSync(path.dirname(AUTH_FILE), { recursive: true });
  });

  test.afterAll(() => {
    // 登录态文件供后续 project 复用；重新登录前可删除 .auth 目录
  });

  test("验证登录并保存登录态", async ({ page }) => {
    const user = process.env.E2E_LOGIN_USER || "";
    const password = process.env.E2E_LOGIN_PASSWORD || "";
    const auto = Boolean(user && password);

    if (auto) {
      // ── 自动模式 ──
      const loginUrl = process.env.E2E_LOGIN_URL || E2E_BASE_URL + (process.env.E2E_LOGIN_PATH || E2E_LOGIN_PATH_DEFAULT);
      const userSelector =
        process.env.E2E_LOGIN_USER_SELECTOR ||
        'input[placeholder*="账号"], input[placeholder*="用户名"], input[name="username"], input[type="text"]';
      const passwordSelector = process.env.E2E_LOGIN_PASSWORD_SELECTOR || 'input[placeholder*="密码"], input[type="password"]';

      await page.goto(loginUrl);
      await page.locator(userSelector).first().fill(user);
      await page.locator(passwordSelector).first().fill(password);
      await page.getByRole("button", { name: /登录|登\\s*录|LOGIN/i }).first().click();
    } else {
      // ── 人工模式（验证码/SSO/MFA 均可）──
      await page.goto(E2E_BASE_URL);
      if (/login|oauth/i.test(page.url())) {
        console.log("[auth] 请在浏览器中完成登录（支持验证码/SSO）；成功进入系统后脚本自动保存登录态。");
      }
    }

    await page.waitForURL((url) => !/login|oauth/i.test(String(url)), { timeout: MANUAL_LOGIN_TIMEOUT_MS });
    await page.context().storageState({ path: AUTH_FILE });
    expect(fs.existsSync(AUTH_FILE), "storageState 应已保存").toBe(true);
    console.log("[auth] 登录态已保存: " + AUTH_FILE);
  });
});
`;
}

// ── 模板：ROUND1 只读冒烟（证据附件版）──────────
function tplRound1() {
  return `/**
 * ROUND1 只读冒烟 — 批量页面（fixtures/pages.js）
 *
 * 硬门:
 * 1. 登录态有效（跳转登录页 = 失败，不是 skip）
 * 2. 页面必须渲染表格或明确空态（防白屏）
 * 3. 必须观察到至少一个业务响应（防"只看元素"的假通过），响应/失败清单 attach 进报告
 * 4. HTTP >= 400 / 业务码非成功 / console error / pageerror 任一出现即失败
 * 5. 只读模式下观察到写请求即失败；可写页面必须存在可见业务操作按钮
 */
import { test, expect } from "@playwright/test";
import { monitorPage } from "../support/network-monitor.js";
import { assertAuthenticated } from "../support/environment.js";
import { sel } from "../support/selectors.js";
import { PAGES } from "../fixtures/pages.js";

async function waitForContent(page) {
  await page.waitForSelector(sel.gridWait, { timeout: 30_000 });
  await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
}

test.describe("ROUND1 只读冒烟", () => {
  test.afterEach(async ({ page }) => {
    await page.context().clearCookies();
  });

  for (const pageEntry of PAGES) {
    test.describe(\`\${pageEntry.pageId} \${pageEntry.name}\`, () => {
      let monitor;
      test.beforeEach(async ({ page }) => {
        monitor = await monitorPage(page, pageEntry);
        await page.goto(pageEntry.route, { waitUntil: "domcontentloaded" });
      });

      test(\`验证页面渲染表格或明确空态 [\${pageEntry.pageId}]\`, async ({ page }, testInfo) => {
        test.setTimeout(60_000);

        await assertAuthenticated(page);
        await waitForContent(page);

        const rowCount = await page.locator(sel.row).count();
        const hasEmptyState = (await page.locator(sel.empty).count()) > 0;
        expect(
          rowCount > 0 || hasEmptyState,
          pageEntry.pageId + " 未渲染表格数据或明确空态，疑似白屏或模块未挂载",
        ).toBeTruthy();

        await monitor.assertClean(pageEntry.pageId + " round1", testInfo);
      });

      if (pageEntry.writable) {
        test(\`检查业务操作入口可见 [\${pageEntry.pageId}]\`, async ({ page }, testInfo) => {
          await assertAuthenticated(page);
          await waitForContent(page);

          const businessAction = page.getByRole("button", {
            name: /新增|修改|编辑|删除|保存|提交|下达|确认|完成|退回/,
          });
          await expect(
            businessAction.first(),
            pageEntry.pageId + " 标记为可写，但没有可见业务操作按钮",
          ).toBeVisible();

          await monitor.assertClean(pageEntry.pageId + " round1-btn", testInfo);
        });
      }
    });
  }
});
`;
}

// ── 模板：ROUND1 逐页深度（A 组深用例）──────────
function tplRound1Detail() {
  return `/**
 * ROUND1 逐页深度 — 列头渲染 / 搜索收敛 / 重置恢复 / 字典翻译（A 组深用例）
 *
 * 与冒烟不同：深度用例逐列断言（AG Grid col-id / el-table 表头 label）、
 * 验证"搜索→结果收敛→重置→恢复全量"闭环、验证字典列翻译为中文（而非原始编码）。
 * SIT 无数据时优雅 skip（不是假通过也不是硬失败）。
 */
import { test, expect } from "@playwright/test";
import { assertAuthenticated } from "../support/environment.js";
import { sel } from "../support/selectors.js";
import { PAGES } from "../fixtures/pages.js";
import { monitorPage } from "../support/network-monitor.js";

async function waitForGrid(page, timeout = 30_000) {
  await page.waitForSelector(sel.gridWait, { timeout });
  await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
}

async function rowCount(page) {
  return page.locator(sel.row).count();
}

async function cellText(page, colName) {
  // AG Grid（steel 适配）: 按 col-id；el-table: 按表头 label 定位列索引
  if (typeof sel.colCell === "function") {
    const agCell = page.locator(sel.colCell(colName));
    if ((await agCell.count()) > 0) return ((await agCell.first().textContent()) ?? "").trim();
  }
  const headers = page.locator(sel.headerCells);
  const headerCount = await headers.count();
  for (let i = 0; i < headerCount; i++) {
    const text = ((await headers.nth(i).textContent()) ?? "").trim();
    if (text.includes(colName)) {
      const cell = page.locator(sel.row).first().locator("td").nth(i);
      if ((await cell.count()) > 0) return ((await cell.textContent()) ?? "").trim();
    }
  }
  return "";
}

async function fillQueryInput(page, label, value) {
  const input = page
    .locator(sel.queryForm || ".el-form-item, .el-row, form")
    .filter({ hasText: label })
    .locator('input[type="text"], input:not([type])')
    .first();
  await expect(input, "查询输入框 " + label + " 应可见").toBeVisible({ timeout: 10_000 });
  await input.fill(value);
}

async function clickButton(page, name) {
  const btn = page.getByRole("button", { name }).first();
  await expect(btn).toBeVisible({ timeout: 10_000 });
  await btn.click();
  await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
}

const DICT_CJK_ONLY = process.env.E2E_DICT_CJK_ONLY !== "0";

test.describe("ROUND1 逐页深度", () => {
  test.afterEach(async ({ page }) => {
    await page.context().clearCookies();
  });

  for (const pageEntry of PAGES) {
    const firstQuery = pageEntry.query?.[0];
    const columns = pageEntry.columns || [];

    test.describe(\`\${pageEntry.pageId} \${pageEntry.name} 深度\`, () => {
      let monitor;
      test.beforeEach(async ({ page }) => {
        monitor = await monitorPage(page, pageEntry);
        await page.goto(pageEntry.route, { waitUntil: "domcontentloaded" });
        await assertAuthenticated(page);
        await waitForGrid(page);
      });
      test.afterEach(async ({ page }, testInfo) => {
        if (monitor) await monitor.assertClean(pageEntry.pageId, testInfo);
      });

      if (columns.length > 0) {
        test(\`验证列头按规范渲染 [\${pageEntry.pageId}]\`, async ({ page }) => {
          const rows = await rowCount(page);
          if (rows === 0) test.skip(true, "SIT 无数据，跳过列级断言");
          const headerTexts = ((await page.locator(sel.headerCells).allTextContents()) || []).join("|");
          const missingLabels = columns
            .slice(0, 5)
            .filter((c) => c.label && !headerTexts.includes(c.label))
            .map((c) => c.label);
          expect(
            missingLabels,
            \`\${pageEntry.pageId} 以下列头缺失或改名: \${missingLabels.join(",")}\`,
          ).toHaveLength(0);
        });
      }

      // 子表页签（DETAIL_TABS）：逐页签点击后校验网格渲染
      for (const tab of pageEntry.tabs || []) {
        if (!tab.title) continue;
        test(\`验证子表页签渲染: \${tab.title} [\${pageEntry.pageId}]\`, async ({ page }) => {
          const tabItem = page.getByRole("tab", { name: tab.title }).first();
          const found = await tabItem.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false);
          if (!found) test.skip(true, "未找到页签 " + tab.title + "（非页签布局请移除本用例）");
          await tabItem.click();
          await page.waitForSelector(sel.gridWait, { timeout: 30_000 });
          const rows = await rowCount(page);
          const hasEmpty = (await page.locator(sel.empty).count()) > 0;
          expect(rows > 0 || hasEmpty, tab.title + " 页签应渲染网格或空态").toBeTruthy();
        });
      }

      if (firstQuery && firstQuery.label && columns.length > 0) {
        test(\`验证搜索收敛并重置恢复 [\${pageEntry.pageId}]\`, async ({ page }) => {
          const before = await rowCount(page);
          if (before === 0) test.skip(true, "SIT 无数据，跳过搜索断言");

          const probeColumn = columns.find((c) => c.name === firstQuery.name) || columns[0];
          const probeValue = await cellText(page, probeColumn.label || probeColumn.name);
          expect(probeValue, "取首行探针值不应为空").not.toBe("");

          await fillQueryInput(page, firstQuery.label, probeValue);
          await clickButton(page, /查询|搜索/);

          const after = await rowCount(page);
          expect(after, "搜索结果应至少 1 行").toBeGreaterThanOrEqual(1);
          expect(after, "搜索结果不应多于全量").toBeLessThanOrEqual(before);

          await clickButton(page, /重置/);
          const resetRows = await rowCount(page);
          expect(resetRows, "重置后应恢复不少于搜索结果的数据量").toBeGreaterThanOrEqual(after);
        });
      }

      const dictColumns = columns.filter((c) => c.dict && c.name);
      if (dictColumns.length > 0) {
        test(\`验证字典列翻译为中文 [\${pageEntry.pageId}]\`, async ({ page }) => {
          const rows = await rowCount(page);
          if (rows === 0) test.skip(true, "SIT 无数据，跳过字典断言");
          const col = dictColumns[0];
          const text = await cellText(page, col.label || col.name);
          if (!text) test.skip(true, "字典列首行为空，跳过");
          if (DICT_CJK_ONLY) {
            expect(
              /[\\u4e00-\\u9fff]/.test(text),
              \`\${col.name} 应显示字典中文（当前值: \${text}），若原始编码即中文可设 E2E_DICT_CJK_ONLY=0\`,
            ).toBe(true);
          }
          expect(text, "字典列不应显示 0/1 原始标识").not.toMatch(/^(0|1|true|false)$/i);
        });
      }
    });
  }
});
`;
}

// ── 模板：UI 契约（page.route 拦截，不落库）──────
function tplUiContract() {
  return String.raw`/**
 * 只模拟本次操作，其他写请求一律阻断。未提供真实端点时仅验证交互，不判定接口通过。
 */
import { test, expect } from "@playwright/test";
import { assertAuthenticated, isBusinessApi } from "../support/environment.js";
import { monitorPage, matches, mockResult } from "../support/network-monitor.js";
import { sel } from "../support/selectors.js";
import { PAGES } from "../fixtures/pages.js";

test.describe("UI 契约（拦截模拟）", () => {
  for (const entry of PAGES.filter(p => p.writable)) {
    test.describe(entry.pageId + " " + entry.name, () => {
      let monitor;
      test.beforeEach(async ({ page }) => {
        monitor = await monitorPage(page, entry);
        await page.goto(entry.route, { waitUntil: "domcontentloaded" });
        await assertAuthenticated(page);
        await page.waitForSelector(sel.gridWait, { timeout: 30000 });
        await page.waitForLoadState("networkidle", { timeout: 10000 });
      });
      test.afterEach(async ({ page }, testInfo) => {
        try { if (monitor) await monitor.assertClean(entry.pageId, testInfo, Boolean(entry.api?.operations.page)); }
        finally { await page.context().clearCookies(); }
      });
      const actions = entry.api?.operations.update ? ["create", "update"] : ["create"];
      for (const action of actions) {
        const editing = action === "update";
        test("验证" + (editing ? "编辑" : "新增") + "请求契约（拦截，不落库）[" + entry.pageId + "]", async ({ page }) => {
          const op = entry.api?.operations[action];
          const button = page.getByRole("button", {name: editing ? /编辑|修改/ : /新增|新建|添加|创建/}).first();
          if (editing && !await button.count()) test.skip(true, "缺少可编辑记录，请提供测试样本");
          await expect(button).toBeVisible({timeout: 10000});
          await button.click();
          const dialog = page.locator(sel.dialog).first();
          if (!await dialog.waitFor({state:"visible",timeout:10000}).then(() => true, () => false)) {
            test.skip(true, "未定位到弹窗，请按实际交互提供选择器");
          }
          const fill = dialog.locator('[data-testid="wl-test-fill"], [data-testid="steel-test-fill"]').first();
          const marker = editing ? "UI_EDIT" : "UI_CONTRACT";
          const usingHook = await fill.count() > 0;
          if (usingHook) await fill.click();
          else await dialog.locator('input[type="text"]:visible:not([disabled]):not([readonly]), input:not([type]):visible:not([disabled]):not([readonly])').first().fill(marker);

          const writes = [];
          await page.route("**/*", route => {
            const req = route.request();
            const expected = op ? matches(req, op) :
              isBusinessApi(req.url()) && req.method() === "POST" && /\/(?:save|create)$/.test(new URL(req.url()).pathname);
            if (!expected) return route.fallback();
            writes.push(req);
            if (writes.length > 1 || !["POST", "PATCH", "PUT"].includes(req.method())) return monitor.block(route, "写接口方法错误或重复提交");
            return route.fulfill(mockResult(monitor.api, "MOCK-ID"));
          });
          await dialog.locator(sel.dialogConfirm).last().click();
          await expect.poll(() => writes.length > 0 || monitor.failed, {timeout:10000, message:"未观察到保存请求"}).toBe(true);
          await page.waitForLoadState("networkidle", {timeout:10000});
          expect(writes, "未匹配接口或重复提交 " + (op?.path || action)).toHaveLength(1);
          const body = writes[0].postDataJSON();
          expect(body && typeof body === "object" && !Array.isArray(body) &&
            Object.values(body).some(v => v != null && String(v).trim()), "写请求需包含有效业务字段").toBeTruthy();
          if (!editing) {
            for (const key of monitor.api.required) {
              expect(body[key] != null && String(body[key]).trim() !== "", "缺少必填字段 " + key).toBeTruthy();
            }
          }
          if (!usingHook) expect(Object.values(body), "表单内容与提交数据不一致").toContain(marker);
          await expect(dialog).toBeHidden({timeout:5000});
          if (!op) test.skip(true, "交互已模拟，缺少 API 契约，未验证真实写端点");
        });
      }
    });
  }
});
`;
}

function tplRound2UI(primary, apiPrefix, ctx, uiFields, testFill) {
  const fillFields = uiFields.map(f => ({ name: f.name, label: f.label }));
  return `/**
 * ROUND2 受控写入（UI 级数据闭环）。进入页面前隔离所有写请求，只放行一次符合契约的保存。
 */
import { test, expect } from "@playwright/test";
import { sel } from "../support/selectors.js";
import { monitorPage, matches } from "../support/network-monitor.js";
import { RunLedger } from "../support/run-ledger.js";
import { cleanupLedger, confirmCreated } from "../support/cleanup.js";
import { parseEnvelope, readRecords } from "../support/api-probe.js";
import { requireStoredAuth, requireWriteApproval, assertAuthenticated, captureAuthorizationHeader, API } from "../support/environment.js";
import { PAGES } from "../fixtures/pages.js";

const PAGE = PAGES[0];
const fields = ${JSON.stringify(fillFields)};

test.describe("ROUND2 受控写入(UI) — " + PAGE.name, () => {
  test.beforeAll(() => {
    requireStoredAuth();
    requireWriteApproval();
  });
  test.afterAll(() => { /* 账本保留供复查 */ });
  test("新增数据真实落库并零污染清理", async ({ page, request }, testInfo) => {
    const monitor = await monitorPage(page, PAGE);
    const getAuthorization = captureAuthorizationHeader(page);
    await page.goto(PAGE.route, {waitUntil:"domcontentloaded"});
    await assertAuthenticated(page);
    await page.waitForLoadState("networkidle", {timeout:10000});
    await monitor.assertClean(PAGE.name, testInfo);
    await page.getByRole("button", { name: /新增|新建|添加/ }).first().click();
    const dialog = page.locator(sel.dialog).first();
    await expect(dialog).toBeVisible();
    const ledger = new RunLedger();
    const marker = "AT_" + ledger.runId;
    ${testFill ? `const fillBtn = dialog.locator('[data-testid="wl-test-fill"], [data-testid="steel-test-fill"]').first();
    if (await fillBtn.count()) await fillBtn.click();` : ""}
    for (const {label, name} of fields) {
      const placeholder = [label, name].filter(Boolean).map(text => "input[placeholder*=" + JSON.stringify(text) + "]").join(", ");
      await dialog.locator(placeholder).first().fill(marker);
    }
    const token = getAuthorization() || process.env.E2E_TOKEN;
    const baseline = await readRecords(request, token);
    let entry, problem, saving, attempts = 0;
    const commit = async route => {
      const req = route.request();
      try {
        const payload = req.postDataJSON();
        if (!payload || !Object.values(payload).includes(marker)) return monitor.block(route, "保存请求缺少本轮标记");
        entry = ledger.beginWrite();
        const response = await route.fetch({maxRedirects:0, timeout:15000});
        const body = await parseEnvelope(response);
        await confirmCreated(request, token, ledger, entry, baseline, body);
        await route.fulfill({response});
      } catch (error) {
        problem = error;
        return monitor.block(route, error.message);
      }
    };
    await page.route("**/*", route => {
      if (!matches(route.request(), API.operations.create)) return route.fallback();
      if (++attempts !== 1) return monitor.block(route, "重复新增请求");
      saving = commit(route);
      return saving;
    });
    try {
      await dialog.locator(sel.dialogConfirm).last().click();
      await expect.poll(() => attempts, {timeout:10000, message:"未发出契约新增请求"}).toBeGreaterThan(0);
      await saving;
      if (problem) throw problem;
      expect(attempts, "应只提交一次契约创建接口").toBe(1);
      expect(entry?.owned, "未读回本次创建的记录").toBe(true);
      await expect(dialog).toBeHidden();
      await monitor.assertClean(PAGE.name, testInfo);
      await testInfo.attach("round2-save.json", {body:Buffer.from(JSON.stringify({recordId:entry.recordId,businessKey:marker})), contentType:"application/json"});
    } finally {
      await saving?.catch(() => {});
      if (entry?.owned) await cleanupLedger(request, token, ledger);
    }
    expect(ledger.summary().pending).toBe(0);
  });
});
`;
}

function tplRound2API(primary, apiPrefix, ctx) {
  const requiredFields = extractWritableFields(ctx.summary || {});
  const payloadLines = requiredFields.map(f => `    [${JSON.stringify(f.name)}]: ${dummyLiteral(f)},`).join("\n");
  return `/**
 * 受控写入。使用契约声明的清理接口 ${String(ctx.summary?.operations?.find(op => op.key === "remove")?.externalPath || "未声明").replaceAll("*/", "")}。
 * 只有新主键且已读回本轮业务标记才能删除。清理后再次分页回查。
 */
import { test, expect } from "@playwright/test";
import { RunLedger } from "../support/run-ledger.js";
import { cleanupLedger, confirmCreated } from "../support/cleanup.js";
import { apiRequest, readRecords } from "../support/api-probe.js";
import { requireWriteApproval, API } from "../support/environment.js";

function buildPayload(runId) {
  return {
${payloadLines}
    remark: "AT_" + runId,
  };
}

test.describe("ROUND2 受控写入 — " + ${JSON.stringify(primary.name)}, () => {
  test.beforeAll(() => { requireWriteApproval(); });
  test.afterAll(() => { /* 账本保留供复查 */ });
  test("新增数据真实落库并零污染清理", async ({ request }, testInfo) => {
    const token = process.env.E2E_TOKEN;
    const baseline = await readRecords(request, token);
    const ledger = new RunLedger();
    const entry = ledger.beginWrite();
    try {
      const created = await apiRequest(request, token, API.operations.create, buildPayload(ledger.runId));
      await confirmCreated(request, token, ledger, entry, baseline, created);
      expect(entry.owned, "未核实新记录归属").toBe(true);
      await testInfo.attach("round2-save.json", {
        body: Buffer.from(JSON.stringify({recordId:entry.recordId,businessKey:entry.businessKey})), contentType: "application/json",
      });
    } finally {
      if (entry.owned) await cleanupLedger(request, token, ledger);
    }
    expect(ledger.summary().pending, ledger.filePath).toBe(0);
  });
});
`;
}

// ── 模板：隔离流程（高风险 B 组）─────────────────
function tplQuarantine() {
  return `/**
 * 隔离流程 — 高风险 B 组（默认全部 skip，fixtures/suites.js 强校验隔离声明不漂移）
 *
 * 隔离准入判断（满足任一即应隔离，禁止默认执行）:
 *   1. 共享业务状态变更（如计划下达/退回/分割——影响他人测试数据）
 *   2. 无测试专属数据（无法保证操作对象属于本次 runId）
 *   3. 无可靠逆操作（清理不能恢复原状态）
 *
 * 解除隔离前必须: 准备测试专属种子数据 + 实现可靠逆操作 + 移除 test.skip 并
 * 在 fixtures/suites.js 把本文件移出 QUARANTINED_FLOW_SPECS（否则加载即 fail）。
 *
 * 种子数据声明（解除隔离时填写）:
 *   - <计划号/单号>: <用途>（属测试账号所有，可安全变更）
 */
import { test } from "@playwright/test";

test.describe("隔离流程（高风险，默认全部 skip）", () => {
  test.beforeEach(async ({ page }) => {
    // 隔离流程即使被解除也必须先过写入门禁
    const { requireWriteApproval } = await import("../support/environment.js");
    requireWriteApproval();
    await page.goto("/");
  });

  test.afterEach(async ({ page }) => {
    await page.context().clearCookies();
  });

  test.skip("B1 <按实际业务填写：如计划下达→验证状态→取消恢复>", () => {
    // 解除隔离后按 A/B/C 编号体系补全步骤与断言
    throw new Error("补齐真实业务步骤和断言后再解除隔离");
  });

  test.skip("B2 <按实际业务填写：如浇次分割/合并>", () => {
    throw new Error("补齐真实业务步骤和断言后再解除隔离");
  });
});
`;
}

// ── 模板：恢复清理 ──────────────────────────────
function tplCleanupSpec() {
  return `/**
 * 按账本恢复清理
 *
 * 用法: set E2E_LEDGER_FILE=./reports/ledgers/ledger-TSxxxx.json && npm run e2e:cleanup
 */
import path from "node:path";
import { test, expect } from "@playwright/test";
import { RunLedger } from "../support/run-ledger.js";
import { cleanupLedger } from "../support/cleanup.js";

test.describe("恢复清理", () => {
  test.beforeAll(() => {
    if (!process.env.E2E_LEDGER_FILE) {
      throw new Error("恢复清理必须显式设置 E2E_LEDGER_FILE，禁止猜测或批量清理。");
    }
  });

  test.afterAll(() => {
    // 清理完成后账本标记为 clean；失败时账本保留 pending 状态供下次恢复
  });

  test("验证按账本恢复清理未完成的测试数据", async ({ request }) => {
    const ledger = RunLedger.load(path.resolve(process.env.E2E_LEDGER_FILE));
    const token = process.env.E2E_TOKEN || "";
    await cleanupLedger(request, token, ledger);
    expect(ledger.summary().pending).toBe(0);
  });
});
`;
}

// ── 辅助：契约可写字段（API 级 payload 用）──────
function extractWritableFields(summary) {
  const fields = [];
  if (Array.isArray(summary.fields)) {
    for (const f of summary.fields) {
      if (f.requiredOnCreate) fields.push({ name: f.name, type: f.javaType || "String", comment: f.comment || f.name });
    }
  } else if (summary.fields?.createRequest) {
    for (const f of summary.fields.createRequest) {
      if (f.required) fields.push({ name: f.name, type: f.type || "string", comment: f.description || f.name });
    }
  }
  if (fields.length === 0 && Array.isArray(summary.fields)) {
    for (const f of summary.fields.slice(0, 3)) {
      if (f.writable !== false && !f.primaryKey && !f.isPrimaryKey && !f.isId && !["id", "pkId", "uuid"].includes(f.name)) fields.push({ name: f.name, type: f.javaType || "String", comment: f.comment || f.name });
    }
  }
  return fields;
}

function dummyLiteral(field) {
  const type = (field.type || "String").toLowerCase();
  if (type.includes("decimal") || type.includes("double") || type.includes("float")) return "1.5";
  if (type.includes("int") || type.includes("long")) return "1";
  if (type.includes("date")) return '"2026-01-01 00:00:00"';
  return '"AT_" + runId';
}

// ── 模板：README ────────────────────────────────
function tplReadme(pageName, writeConfirm, isUiRound2, pageCount, derivedCount, ui, workstation) {
  return `# E2E 测试工程 — ${pageName}

由 wl-skills-test run-gen --type e2e 生成（模式源自 wl-ui-produce 炼钢平台实战，7 层 project 编排）。
页面清单见 \`fixtures/pages.js\`（共 ${pageCount} 个页面）。${derivedCount > 0 ? `⚠️ 其中 ${derivedCount} 个路由为 dir 推导（routeSource: "derived"），真实路由常与目录无关（如 /lgBaseData/lgBaseDataMaster），请提供 routes.json（pageId→路由）或直接修正 pages.js。` : ""}

> UI 适配：\`support/selectors.js\` 当前为 **${ui}**（可 \`E2E_UI\` 运行时切换 element-plus/steel/ant-design，换组件库只改这一个文件）。
> 浏览器：默认 chromium；无下载环境可 \`set E2E_CHANNEL=chrome\` 使用系统 Chrome。${workstation ? "\n> 已生成工位页契约测试（workstation.spec.js，save/submit 全拦截零污染）。" : ""}

## 快速开始

\`\`\`bash
npm install
npx playwright install chromium

# 环境变量（按目标系统调整）
set E2E_BASE_URL=http://localhost:8080
set E2E_API_PREFIX=/api

npm run e2e:auth          # 0. 登录态（默认人工模式，兼容验证码/SSO；配 E2E_LOGIN_USER/PASSWORD 走自动）
npm run e2e               # 1. ROUND1 只读冒烟
npm run e2e:detail        # 2. ROUND1 逐页深度（搜索收敛/重置/字典翻译）
npm run e2e:ui-contract   # 3. UI 契约（模拟新增和编辑，仅读取测试环境数据）

# 4. ROUND2 受控写入（三重门禁，默认禁止）
set E2E_ENABLE_WRITE=1
set E2E_WRITE_CONFIRM=${writeConfirm}
set E2E_ALLOWED_WRITE_HOSTS=localhost
npm run e2e:round2

npm run e2e:quarantine:list   # 5. 查看隔离组（高风险流程，默认全部 skip）
set E2E_LEDGER_FILE=./reports/ledgers/ledger-TSxxxx.json
npm run e2e:cleanup           # 6. 按账本恢复清理
npm run e2e:report            # 查看 HTML 报告（含证据附件）
\`\`\`

## 7 层 project 与风险分层

| project | 风险 | 门禁 | 证据 |
|---------|------|------|------|
| auth-setup | 登录 | 无 | .auth/user.json |
| round1-readonly | 只读 | 无 | 业务响应 JSON 附件 |
| round1-detail | 只读 | 无 | 列级/搜索收敛断言 |
| ui-contract | 模拟写入 | 接口与表单契约 | 唯一提交、字段与弹窗结果 |
| round2-write | 写入+自动清理 | ENABLE_WRITE + WRITE_CONFIRM + 主机白名单 | 账本 + 落库校验 |
| quarantine | 高风险 | 隔离声明（suites.js 校验不漂移） | — |
| cleanup | 精确清理 | 写入授权及指定账本 | 归属和清理后主键复查 |

## 工程强校验（config 加载即 fail，防假闭环）

\`fixtures/suites.js\` 的 \`assertE2ESpecCatalog()\` 在 playwright.config.js 加载阶段执行：
未归类 spec / 重复归属 / 清单有但文件缺失 / test.only / 写入组缺安全标记（requireWriteApproval、new RunLedger、finally、cleanupLedger）/ 截断 Bearer 前缀 / 隔离声明漂移 / UI 契约缺 page.route —— 任一命中即拒绝运行。

也可独立执行: \`npx @agile-team/wl-skills-test e2e-check --target ./e2e\`

## 五道硬门

1. 导航前安装拦截与监听。首屏错误、请求失败和未决响应会保留在报告中。
2. 只放行已声明的 POST 查询。缺少接口定义时请补齐 page-spec.apiContract，不要将写入端点声明成查询。
3. 登录态失效或跳转登录页时中止。弹窗仅模拟本次提交，缺少端点时标记跳过。
4. 查询取得完整分页基线后，先登记写入意图，再发送请求。只允许删除新增且已读回本轮业务标记的主键。
5. 删除后重新按主键核验。清理失败可恢复，旧账本和归属未确认的记录请人工核对，勿重复执行写入。

ROUND2 当前为 **${isUiRound2 ? "UI 级闭环" : "API 级闭环"}**。请核对契约中的成功码、主键和分页字段，确保删除接口显式限定单条主键。
`;
}
