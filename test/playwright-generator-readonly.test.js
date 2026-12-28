import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { generatePlaywrightScript } from "../lib/playwright-generator.js";

function sample(t, page = false, linked = true) {
  const root = mkdtempSync(join(tmpdir(), "wl-standalone-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "api.json"), JSON.stringify({
    kind: "wl-api-contract", schemaVersion: 1, resource: { entity: "订单" },
    operations: { page: { method: "POST", externalPath: "/service/list" }, create: { method: "POST", externalPath: "/service/save" } },
    transport: { responseEnvelope: { successCode: 0, codeField: "status", messageField: "msg", dataField: "result" },
      pagination: { requestCurrent: "index", requestSize: "limit", recordsPath: "rows", totalPath: "count" } },
  }));
  writeFileSync(join(root, "page.json"), JSON.stringify({
    page: '订单"列表', dir: "src/views/order", mode: "LIST", toolbar: [{ label: "新增", action: "add" }],
    columns: [{ label: "订单号" }], query: [{ label: "订单号", name: "id" }], apiContract: linked ? "./api.json" : undefined,
  }));
  const source = generatePlaywrightScript(join(root, page ? "page.json" : "api.json"), { baseUrl: "https://offline.invalid", token: "never-inline" });
  assert.doesNotMatch(source, /never-inline|\.el-|\.n-|\/service\/save/);
  const hooks = { tests: [] };
  const suite = Object.assign((title, body) => hooks.tests.push(body), {
    describe: (_, body) => body(), skip: () => {}, use: options => assert.equal(options.serviceWorkers, "block"),
    beforeEach: fn => hooks.before = fn, afterEach: fn => hooks.after = fn,
  });
  const expect = value => ({ toBeTruthy: () => assert.ok(value), toEqual: rhs => assert.deepEqual(value, rhs),
    toBeLessThanOrEqual: limit => assert.ok(value <= limit) });
  // Only the generated synthetic fixture runs. Replace Playwright and process with local stand-ins.
  new Function("test", "expect", "process", source.replace(/^import .*;/, ""))(suite, expect, { env: {} });
  return hooks;
}

const good = { status: 0, result: { rows: [{ id: "1" }], count: 1 } };
const response = (body, ok = true) => ({ ok: () => ok, json: async () => body });
test("generated API spec checks declared fields, HTTP, business errors and row shape without writes", async t => {
  const { tests } = sample(t);
  assert.equal(tests.length, 1);
  const run = result => tests[0]({ request: { fetch: async (url, opts) => {
    assert.equal(url, "https://offline.invalid/service/list");
    assert.equal(opts.maxRedirects, 0);
    assert.deepEqual(opts.data, { index: 1, limit: 10 });
    return result;
  } } });
  await run(response(good));
  for (const item of [response(good, false), response({ ...good, status: 2000 }), response({ ...good, msg: "查询失败" }),
    response({ ...good, result: { rows: {}, count: 0 } }), response({ ...good, result: { rows: [], count: 5 } })]) await assert.rejects(run(item));
});

function browser(hooks, body) {
  let intercept, accept, receive;
  const context = { route: async (_, fn) => { intercept = fn; } };
  const req = (method, path) => ({ method: () => method, url: () => "https://offline.invalid" + path });
  const page = {
    waitForResponse: fn => new Promise(resolve => { accept = fn; receive = resolve; }),
    goto: async () => {
      assert.equal(typeof intercept, "function");
      if (body) {
        const first = { ...response(body), request: () => req("POST", "/service/list") };
        assert.equal(accept(first), true);
        receive(first);
      }
      return response({});
    },
  };
  return { start: () => hooks.before({ context, page }), end: () => hooks.after({ page }),
    probe: (method, path, ok = true) => intercept({ request: () => req(method, path), continue: () => "sent", abort: () => "blocked",
      fetch: ({ maxRedirects }) => { assert.equal(maxRedirects, 0); return response(good, ok); }, fulfill: () => "queried" }) };
}

test("generated page guard runs before navigation and rejects undeclared writes, redirects and early failures", async t => {
  const hooks = sample(t, true);
  const page = browser(hooks, good);
  await page.start();
  assert.equal(await page.probe("POST", "/service/list"), "queried");
  assert.equal(await page.probe("POST", "/service/list", false), "blocked");
  assert.equal(await page.probe("PUT", "/service/list"), "blocked");
  assert.equal(await page.probe("POST", "/service/save"), "blocked");
  assert.equal(await page.probe("GET", "/service/delete/1"), "blocked");
  await assert.rejects(page.end());
  await assert.rejects(browser(hooks, { ...good, status: 5000 }).start(), /列表查询异常/);
});

test("unlinked page generates DOM checks only and does not guess query endpoints", async t => {
  const page = browser(sample(t, true, false));
  await page.start();
  assert.equal(await page.probe("GET", "/assets/a.js"), "sent");
  assert.equal(await page.probe("POST", "/service/list"), "blocked");
  await assert.rejects(page.end());
});
