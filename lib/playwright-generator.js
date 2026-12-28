/** 独立 Playwright 脚本只读。写入需要带归属核验和清理账本的受控工程。 */
import { consumeContract, assertApiFacts } from "./contract-consumer.js";

function listFacts(summary) {
  if (summary.apiFactsStatus !== "resolved") return null;
  const page = summary.operations.find(op => op.key === "page");
  if (!page) return null;
  const { method, externalPath } = page;
  if (!["GET", "POST"].includes(method) || !/^\/(?!\/)/.test(externalPath) || /[?#\\{}]|\.\.|:\/\//.test(externalPath)
    || summary.operations.some(op => op.key !== "page" && op.method === method && op.externalPath === externalPath)) {
    throw new Error("列表查询需要唯一、明确的 GET/POST 接口路径");
  }
  const transport = summary.transport || {};
  const env = transport.responseEnvelope || {};
  const paging = transport.paginationConfig || {};
  return {
    method, externalPath, success: transport.successCode ?? env.successCode ?? 2000,
    code: env.codeField || "code", message: env.messageField || "message", data: env.dataField || "data",
    current: paging.requestCurrent || "current", size: paging.requestSize || "size",
    limit: Math.min(Number(transport.pagination) || 10, Number(transport.maxSize) || 100),
    records: paging.responseRecords || paging.recordsPath || "records",
    total: paging.responseTotal || paging.totalPath || "total",
  };
}

const CHECK_LIST = String.raw`
const endpoint = BASE_URL + API.externalPath;
const lookup = (value, path) => path.split(".").reduce((row, key) => row?.[key], value);
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);

async function checkList(response) {
  expect(response.ok()).toBeTruthy();
  const body = await response.json();
  const code = body?.[API.code];
  if (!isRecord(body) || !["number", "string"].includes(typeof code) || !String(code).trim()
    || String(code) !== String(API.success) || body.success === false || body.ok === false
    || /(异常|失败|错误|超时|禁止|拒绝|无效|非法|回滚|\b(?:failed|failure|error|denied|rollback)\b)/i.test(body[API.message] ?? body.msg ?? "")) {
    throw new Error("列表查询异常：请检查业务响应和契约成功码");
  }
  const field = key => key.startsWith(API.data + ".") ? lookup(body, key) : lookup(body[API.data], key);
  const rows = field(API.records);
  const total = field(API.total);
  if (!Array.isArray(rows) || !rows.every(isRecord) || !Number.isSafeInteger(total)
    || total < rows.length || (total > 0 && !rows.length)) throw new Error("列表记录与分页总数不一致");
  return rows;
}
`;

function apiScript(summary) {
  return `
test.describe(${JSON.stringify(summary.entity || "列表")}, () => {
  test("查询列表返回成功", async ({ request }) => {
    const token = process.env.API_TOKEN;
    const response = await request.fetch(endpoint, {
      method: API.method, maxRedirects: 0,
      headers: token ? { Authorization: token } : {},
      [API.method === "GET" ? "params" : "data"]: { [API.current]: 1, [API.size]: API.limit },
    });
    const rows = await checkList(response);
    expect(rows.length).toBeLessThanOrEqual(API.limit);
  });
});
`;
}

function pageScript(summary, api) {
  const route = summary.route || "/";
  if (!/^\/(?!\/)/.test(route) || route.includes("\\")) throw new Error("页面需要站内相对路由");
  const names = list => [...new Set((list || []).map(item => item.label).filter(Boolean))].slice(0, 3);
  const columns = names(summary.columns);
  const inputs = names(summary.queryFields.filter(field => ["input", "textarea"].includes(field.type)));
  return `
const PAGE_PATH = ${JSON.stringify(route)};
const columns = ${JSON.stringify(columns)};
const inputs = ${JSON.stringify(inputs)};
const violations = new WeakMap();
test.use({ serviceWorkers: "block" });

function isQuery(request) {
  if (!API || request.method() !== API.method) return false;
  const url = new URL(request.url());
  const target = new URL(endpoint);
  return url.origin === target.origin && url.pathname === target.pathname;
}

async function observeQuery(page, action) {
  if (!API) return action();
  const [response] = await Promise.all([
    page.waitForResponse(res => isQuery(res.request()), { timeout: 10000 }),
    action(),
  ]);
  await checkList(response);
}

test.describe(${JSON.stringify(summary.pageName || "页面")}, () => {
  test.beforeEach(async ({ page, context }) => {
    const blocked = [];
    violations.set(page, blocked);
    await context.route("**/*", async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (req.method() === "OPTIONS") return route.continue();
      if (isQuery(req)) {
        try {
          const response = await route.fetch({ maxRedirects: 0 });
          await checkList(response);
          return route.fulfill({ response });
        } catch (error) {
          blocked.push(error.message);
          return route.abort("blockedbyclient");
        }
      }
      const unsafe = /(?:^|\\/)(?:save|create|add|update(?:ById)?|delete(?:ById)?|remove|submit|confirm|release|cancel|batch|import)(?:\\/|$)/i;
      if (["GET", "HEAD"].includes(req.method()) && !unsafe.test(path)) return route.continue();
      blocked.push(req.method() + " " + path);
      return route.abort("blockedbyclient");
    });
    await observeQuery(page, async () => {
      const navigation = await page.goto(BASE_URL + PAGE_PATH, { waitUntil: "domcontentloaded" });
      expect(navigation?.ok()).toBeTruthy();
    });
  });

  test.afterEach(async ({ page }) => {
    expect(violations.get(page), "只读用例拦截了未声明的写入").toEqual([]);
  });

  test("列表页正常加载", async ({ page }) => {
    if (!columns.length) await expect(page.locator('table, [role="grid"], [role="table"]').first()).toBeVisible();
    for (const label of columns) await expect(page.getByText(label, { exact: true }).first()).toBeVisible();
  });
${inputs.length ? `
  test("查询条件可输入", async ({ page }) => {
    for (const label of inputs) {
      const input = page.getByLabel(label, { exact: true }).or(page.getByPlaceholder(label)).first();
      await input.fill("测试数据");
      await expect(input).toHaveValue("测试数据");
    }${api ? `
    await observeQuery(page, () => page.getByRole("button", { name: /^(查询|搜索)$/ }).click());` : ""}
  });` : ""}
});
`;
}

export function generatePlaywrightScript(contractPath, options = {}) {
  const { summary, type } = consumeContract(contractPath, { _readFiles: options._readFiles });
  const isPage = type === "page-spec";
  if (!isPage) assertApiFacts(summary);
  const api = listFacts(summary);
  if (!isPage && !api) throw new Error("独立只读脚本需要契约声明 page 查询接口，写入请使用受控 E2E 工程");
  const origin = new URL(options.baseUrl || "http://localhost:8080");
  if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash) {
    throw new Error("请提供不含凭据、查询参数或片段的 HTTP(S) 服务地址");
  }
  const writes = summary.operations.some(op => ["create", "update", "remove"].includes(op.key));
  return `import { test, expect } from "@playwright/test";

const BASE_URL = (process.env.BASE_URL || ${JSON.stringify(origin.href)}).replace(/\\/+$/, "");
const API = ${JSON.stringify(api)};
${api ? CHECK_LIST : '// 未关联接口契约，仅验证页面元素和输入，不代表业务接口通过。'}
${isPage ? pageScript(summary, api) : apiScript(summary)}
${writes ? 'test.skip("新增数据完整闭环及其他写入需受控 E2E 工程和清理账本", () => {});' : ""}
`;
}
