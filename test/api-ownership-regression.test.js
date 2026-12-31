import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { runApiTests } from "../lib/api-executor.js";
import { consumeContract } from "../lib/contract-consumer.js";

const page = { method: "POST", externalPath: "/orders/list" };
const operations = {
  page, create: { method: "POST", externalPath: "/orders/add" },
  update: { method: "PUT", externalPath: "/orders/{id}" },
  detail: { method: "GET", externalPath: "/orders/{id}" },
  remove: { method: "DELETE", externalPath: "/orders/{id}" },
};
const fields = ["orderNo", "description"].map(name => ({ name, type: "string", required: true }));
const reply = (data, status = 200, code = status === 200 ? 2000 : status, message = "ok") =>
  Response.json({ code, data, message }, { status });

function contract(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "api-scope-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const contractPath = join(dir, "orders.json");
  writeFileSync(contractPath, JSON.stringify({
    kind: "wl-api-contract", schemaVersion: 1, resource: { module: "orders", entity: "Order" },
    operations, models: { createRequest: fields }, transport: { successCode: 2000 }, ...overrides,
  }));
  return { contractPath, baseUrl: "http://fixture.invalid", strictCode: true, requireScopedCleanup: true };
}

// All requests stay in memory. Capture actual mutations separately from the executor's own claims.
async function run(t, mode = "ok", options = {}) {
  const rows = new Map();
  const writes = [];
  let hidden;
  const large = mode.startsWith("large");
  if (large) for (let i = 0; i < 101; i++) rows.set("old" + i, { id: "old" + i, orderNo: "PO-" + i });
  if (mode.startsWith("existing")) rows.set("A", { id: "A", orderNo: "original", description: "keep" });
  let validAttempts = 0;
  const fetchImpl = async (input, { method, body, headers }) => {
    const name = new URL(input).pathname.split("/").at(-1);
    const data = body ? JSON.parse(body) : {};
    if (headers.Authorization?.includes("denied")) return reply(null, options.permission);
    if (name === "list") {
      if (data.description) return mode === "query-error" ? reply(null, 500) : reply({ records: [], total: 0 });
      if (mode === "replaced" && validAttempts > 1) rows.set("A", { id: "A", orderNo: "foreign", description: "keep" });
      const ordered = Array.from(rows.values()).filter(row => !data.orderNo || data.orderNo === row.orderNo);
      if (mode !== "large-page") ordered.reverse();
      const offset = mode === "large-page" ? Math.max(0, data.current - 1) * data.size : 0;
      const records = ordered.slice(offset, offset + Math.min(100, data.size));
      return reply({ records, total: rows.size });
    }
    if (name === "add") {
      if (!data.orderNo || !data.description) return reply(null, options.invalid || 422);
      if (++validAttempts > 1) {
        if (mode === "silent-clone" && validAttempts === 3) {
          rows.set("B", { id: "B", ...data });
          return reply({ id: "A" });
        }
        if (mode === "replay-overwrite") {
          rows.set("A", { id: "A", ...data });
          return reply({ id: "A" });
        }
        if (mode === "foreign-concurrent" && validAttempts === 4) {
          rows.set("B", { id: "B", orderNo: "external", description: "keep" });
          return reply({ id: "B" });
        }
        if (mode === "duplicate-error" || (mode === "race-error" && validAttempts === 4)) return reply(null, 500);
        return reply(null, 409);
      }
      if (!rows.has("A")) rows.set("A", { ...data, id: "A" });
      return reply({ id: "A" }, 200, 2000, mode === "existing-soft" ? "记录已存在" : "ok");
    }
    if (name.startsWith("NOT_EXIST_") && (mode === "probe-upsert" || mode === "probe-found")) {
      if (method === "GET") return mode === "probe-found" ? reply({ id: name }) : reply(null, 404);
      writes.push([method, name]);
      return reply(true);
    }
    if (hidden && name === "A") {
      if (method === "DELETE") writes.push([method, name]);
      if (mode === "hidden-detail") return reply(hidden);
      if (mode === "missing-detail") return reply(null, 500);
      if (mode === "refused-detail") return reply(null, 422);
    }
    if (!rows.has(name)) return reply(null, 404);
    if (method === "GET") {
      if (mode === "empty") return reply(null);
      if (mode === "wrong-id") return reply({ ...rows.get(name), id: "B", owner: name });
      return reply(rows.get(name));
    }
    writes.push([method, name]);
    if (method === "PUT" && mode !== "ignored") rows.set(name, data);
    if (method === "DELETE" && mode !== "residual") {
      if (mode.endsWith("-detail") && !large) hidden = rows.get(name);
      rows.delete(name);
    }
    return reply(true);
  };
  const ops = { ...operations };
  if (mode === "large-page" || options.noDetail) delete ops.detail;
  const result = await runApiTests({
    ...contract(t, { operations: ops, models: { createRequest: fields, queryRequest: fields }, ...options.overrides }),
    fetchImpl, noPermToken: options.permission ? "denied" : undefined,
  });
  assert.equal(result.error, undefined);
  return { ...result, writes, rows, step: kind => result.results.find(s => s.kind === kind) };
}

test("existing, duplicate and replaced IDs never authorize an unrelated update or deletion", async t => {
  for (const mode of ["existing", "existing-soft", "replaced"]) {
    const result = await run(t, mode);
    assert.equal(result.summary.pass, false);
    assert.equal(result.rows.get("A").description, "keep");
    assert.equal(result.summary.cleanup.verified, false);
    assert.equal(result.summary.cleanup.pending, true);
    assert.deepEqual(result.writes, mode === "replaced" ? [["PUT", "A"]] : []);
  }
});

test("an empty initial list cannot prove ownership of a concurrent response with different business data", async t => {
  const result = await run(t, "foreign-concurrent");
  assert.equal(result.summary.pass, false);
  assert.equal(result.summary.cleanup.pending, true);
  assert.equal(result.rows.get("B")?.description, "keep");
  assert.deepEqual(result.writes, [["PUT", "A"], ["DELETE", "A"]]);
});

test("verified new records on a large list use detail or paginated fallback without deleting old rows", async t => {
  for (const mode of ["ok", "large-detail", "large-page"]) {
    const result = await run(t, mode);
    assert.equal(result.summary.pass, true, JSON.stringify(result.results.filter(s => s.status !== "pass")));
    assert.equal(result.summary.cleanup.verified, true);
    assert.equal(result.rows.size, mode === "ok" ? 0 : 101);
    assert.deepEqual(result.writes, [["PUT", "A"], ["DELETE", "A"]]);
  }
});

test("failed first deletion is not masked by a second deletion", async t => {
  const result = await run(t, "residual");
  assert.equal(result.summary.pass, false);
  assert.equal(result.summary.cleanup.pending, true);
  assert.equal(result.step("verify-gone").status, "fail");
  assert.equal(result.writes.filter(([method]) => method === "DELETE").length, 1);
});

test("删除后列表无记录，但详情仍可读、不可用或校验拒绝，不得重删或宣称无残留", async t => {
  for (const mode of ["hidden-detail", "missing-detail", "refused-detail"]) {
    const result = await run(t, mode);
    assert.equal(result.summary.pass, false, mode);
    assert.equal(result.summary.cleanup.verified, false, mode);
    assert.equal(result.summary.cleanup.pending, true, mode);
    assert.equal(result.step("idempotent").status, "fail");
    assert.equal(result.writes.filter(([method]) => method === "DELETE").length, 1);
  }
});

test("不存在主键探针命中存量或更新意外成功，不能继续盲删", async t => {
  const found = await run(t, "probe-found");
  assert.equal(found.summary.pass, false);
  assert.ok(!found.writes.some(([, key]) => key.startsWith("NOT_EXIST_")));
  const upsert = await run(t, "probe-upsert");
  assert.equal(upsert.summary.pass, false);
  assert.equal(upsert.summary.cleanup.pending, true);
  assert.deepEqual(upsert.writes.filter(([, key]) => key.startsWith("NOT_EXIST_")).map(([method]) => method), ["PUT"]);
});

test("重复提交虽然返回同一主键，静默多写或覆盖已验证的更新仍需报告", async t => {
  const clone = await run(t, "silent-clone");
  assert.equal(clone.summary.pass, false);
  assert.equal(clone.summary.cleanup.pending, true);
  assert.equal(clone.summary.cleanup.verified, false);
  assert.ok(clone.rows.has("B"), "不能根据业务键擅自删除未获回执的主键");
  assert.match(clone.step("remove").reason, /未登记/);
  const stale = await run(t, "replay-overwrite");
  assert.equal(stale.summary.pass, false);
  assert.equal(stale.summary.cleanup.pending, true);
  assert.ok(stale.rows.has("A"));
  assert.match(stale.step("remove").reason, /已变化/);
});

test("重复键冲突不能证明必填校验正常，真实重复提交仍然可接受冲突拒绝", async t => {
  const result = await run(t, "ok", { invalid: 409 });
  assert.equal(result.summary.pass, false);
  assert.equal(result.summary.negatives.failed, 2);
  assert.equal(result.step("duplicate").status, "pass");
  assert.match(result.step("negative").reason, /冲突/);
  const custom = await run(t, "ok", { invalid: 409, overrides: { transport: { validationErrorCodes: [409] } } });
  assert.equal(custom.summary.negatives.passed, 2, "无冲突提示且项目明确声明业务校验码时遵循契约");
});

test("只读模式在 CRUD 契约下仅查询列表和详情，不发写探针，不假报可转测", async t => {
  const calls = [];
  const result = await runApiTests({
    ...contract(t), readOnly: true, permWriteProbe: true, noPermToken: "denied",
    fetchImpl: async (url, { method, headers }) => {
      const name = new URL(url).pathname.split("/").at(-1);
      calls.push([method, name]);
      if (headers.Authorization) return reply(null, 403);
      if (name === "list") return reply({ records: [{ id: "existing" }], total: 1 });
      if (name === "existing") return reply({ id: name });
      return reply(null, 404);
    },
  });
  assert.ok(calls.every(([method, name]) => method === "GET" || (method === "POST" && name === "list")), JSON.stringify(calls));
  assert.ok(calls.some(([method, name]) => method === "GET" && name === "existing"));
  assert.equal(result.readOnly, true);
  assert.equal(result.summary.pass, true, JSON.stringify(result.results));
  assert.equal(result.summary.negatives.total, 0);
  assert.match(result.summary.decision, /只读/);
  assert.doesNotMatch(result.summary.decision, /可转测/);
});

test("只读模式在缺少查询操作、读写目标重叠或伪装查询方法时不发出请求", async t => {
  for (const declared of [
    { create: operations.create }, { detail: operations.detail }, { page: { ...page, method: "DELETE" } },
    { detail: { ...operations.detail, method: "PUT" } },
    { page, create: page },
  ]) {
    let requests = 0;
    const result = await runApiTests({ ...contract(t, { operations: declared }), readOnly: true,
      fetchImpl: async () => { requests++; return reply(null, 404); } });
    assert.equal(requests, 0);
    assert.equal(result.errorCode, "READ_ONLY_QUERY_REQUIRED");
    assert.equal(result.readOnly, true);
  }
});

test("认证过期时查询可自动重登，写操作不可在结果不明时自动重放", async t => {
  let saves = 0, logins = 0;
  const result = await runApiTests({
    ...contract(t, { operations: { page, create: operations.create, remove: operations.remove } }),
    token: "expired", auth: { username: "fixture", password: "fixture" },
    fetchImpl: async (url, { headers }) => {
      const endpoint = new URL(url).pathname.split("/").at(-1);
      if (endpoint === "login") { logins++; return reply("fresh"); }
      if (endpoint === "list") return headers.Authorization.endsWith("expired")
        ? reply(null, 401) : reply({ records: [], total: 0 });
      if (endpoint === "add") { saves++; return reply({ id: "possibly-written" }, 401); }
      return reply(null, 404);
    },
  });
  assert.equal(saves, 1);
  assert.equal(logins, 1);
  assert.equal(result.summary.cleanup.pending, true);
  assert.equal(result.summary.pass, false);
  assert.match(result.results.find(s => s.kind === "create").hint, /未自动重放/);
});

test("update checks require an actual change, a nonempty detail and an exact primary key", async t => {
  for (const mode of ["ignored", "empty", "wrong-id"]) {
    const result = await run(t, mode);
    assert.equal(result.summary.pass, false);
    assert.equal(result.step("detail").status, "fail");
  }
  assert.equal((await run(t, "ignored", { noDetail: true })).step("update").status, "fail");
});

test("auth failure and HTTP 5xx are not field validation, authorization, filtering or duplicate rejection", async t => {
  for (const status of [500, 401]) {
    const invalid = await run(t, "ok", { invalid: status, permission: status });
    assert.equal(invalid.summary.pass, false);
    assert.equal(invalid.summary.permissions.failed, 2);
    assert.equal(invalid.summary.negatives.failed, 2);
  }
  const ok = await run(t, "ok", { invalid: 422, permission: 403 });
  assert.equal(ok.summary.pass, true);
  assert.equal(ok.summary.permissions.passed, 2);
  for (const [mode, step] of [["query-error", "query-combine"], ["duplicate-error", "duplicate"], ["race-error", "duplicate-concurrent"]]) {
    const result = await run(t, mode);
    assert.equal(result.summary.pass, false);
    assert.equal(result.step(step).status, "fail");
  }
});

test("malformed records and failed envelopes cannot become a valid empty list or trigger writes", async t => {
  for (const respond of [
    () => reply({ total: 0 }), () => reply({ total: 0, records: {} }),
    () => reply({ total: 1, records: [null] }), () => reply({ total: -1, records: [] }),
    () => reply({ total: 0, records: [] }, 200, 2000, "查询失败，事务回滚"),
    () => Response.json({ code: 2000, success: false, data: { total: 0, records: [] } }),
  ]) {
    const methods = [];
    const result = await runApiTests({ ...contract(t), fetchImpl: async (input, options) => {
      methods.push([new URL(input).pathname, options.method]);
      return respond();
    } });
    assert.ok(methods.every(([path, method]) => path === "/orders/list" || method === "GET"));
    assert.equal(result.summary.pass, false);
    assert.equal(result.results.find(item => item.kind === "smoke").status, "fail");
  }
});

test("profile-specific GET pagination, custom envelopes, code zero and permission codes remain usable", async t => {
  const transport = {
    responseEnvelope: { successCode: 0, codeField: "status", dataField: "payload", messageField: "info" },
    pagination: { requestCurrent: "page", requestSize: "limit", responseRecords: "payload.rows", responseTotal: "payload.count", maxSize: 25 },
    permissionDeniedCodes: [9007],
  };
  const observed = [];
  const result = await runApiTests({
    ...contract(t, { transport, operations: { page: { ...page, method: "GET" } } }),
    noPermToken: "denied",
    fetchImpl: async (url, options) => {
      observed.push([options.method, options.body, new URL(url).search]);
      if (options.headers.Authorization) return Response.json({ status: 9007, info: "denied" });
      return Response.json({ status: 0, payload: { count: 0, rows: [] } });
    },
  });
  assert.equal(result.summary.pass, true, JSON.stringify(result.results));
  assert.equal(result.summary.permissions.passed, 1);
  assert.deepEqual(observed[0], ["GET", undefined, "?page=1&limit=25"]);
});

// Exercise the actual CLI and its exit status, without opening a socket or touching a user project.
function runCli({ contractPath, baseUrl }) {
  const cwd = dirname(contractPath);
  const bin = fileURLToPath(new URL("../bin/wl-skills-test.js", import.meta.url));
  const preload = join(cwd, "backend.mjs");
  writeFileSync(preload, `
    import { appendFileSync } from "node:fs";
    const reply = ${reply.toString()};
    let row;
    globalThis.fetch = async (url, { method, body }) => {
      const target = new URL(url);
      const name = target.searchParams.get("orderKey") ?? target.pathname.split("/").at(-1);
      const data = body ? JSON.parse(body) : {};
      appendFileSync("requests.log", JSON.stringify([method, name, data.orderKey]) + "\\n");
      if (name === "list" || name === "queryPage") return reply({ records: row ? [row] : [], total: row ? 1 : 0 });
      if (name === "add" || name === "save") {
        if (!data.orderNo || !data.description || row) return reply(null, 422);
        row = { ...data, id: "OTHER", orderKey: "MY-ID" };
        return reply({ id: "OTHER", orderKey: "MY-ID" });
      }
      const id = name === "updateById" ? data.orderKey : name;
      if (id !== "MY-ID" || !row) return reply(null, 404);
      if (method === "PUT") row = { ...row, ...data };
      if (method === "DELETE") row = null;
      return reply(row ?? true);
    };
  `);
  const result = spawnSync(process.execPath, [
    "--import", pathToFileURL(preload).href, bin, "run-api", "--contract", basename(contractPath),
    "--base-url", baseUrl, "--strict-code", "--json", "result.json",
  ], { cwd, encoding: "utf8", timeout: 15_000 });
  const calls = join(cwd, "requests.log");
  return { ...result, calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map(JSON.parse) : [] };
}

test("run-api refuses a create without scoped cleanup before any request and preserves read-only tests", t => {
  const { create, remove } = operations;
  for (const [input, reason] of [
    [{ operations: { page, create } }, /按主键删除/],
    [{ operations: { create, remove } }, /列表复查/],
    [{ models: {} }, /新增字段/],
    ...["/orders", "/orders?id=old&id={id}", "/orders/{id}?id=old", "/orders#ignore?id={id}"]
      .map(externalPath => [{ operations: { page, create, remove: { ...remove, externalPath } } }, /未限定主键/]),
  ]) {
    const result = runCli(contract(t, input));
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, reason);
    assert.deepEqual(result.calls, []);
  }
  const query = runCli(contract(t, { operations: { page } }));
  assert.equal(query.status, 0, query.stdout + query.stderr);
  assert.ok(query.calls.length > 0 && query.calls.every(([, name]) => name === "list"));
});

test("run-api uses the declared transport, Kit resource or BD entity key for readback, update and cleanup", t => {
  const ops = Object.fromEntries(Object.entries(operations).map(([key, op]) =>
    [key, { ...op, externalPath: op.externalPath.replace("{id}", "{orderKey}") }]));
  const transport = contract(t, { operations: ops, transport: { primaryKey: "orderKey", successCode: 2000 } });
  const kit = contract(t, { operations: { ...ops, remove: { method: "DELETE", externalPath: "/orders?orderKey={orderKey}" } },
    resource: { entity: "Order", primaryKey: "orderKey" } });
  const bd = contract(t);
  writeFileSync(bd.contractPath, JSON.stringify({
    schemaVersion: 1, rootPackage: "com.example", module: "orders", database: "mysql",
    api: { requestPath: "orders" }, entity: { name: "Order", primaryKey: { name: "orderKey" } },
    fields: fields.map(({ name }) => ({ name, javaType: "String", writable: true, requiredOnCreate: true })),
  }));
  assert.equal(consumeContract(kit.contractPath).summary.primaryKey, "orderKey");
  assert.deepEqual(consumeContract(bd.contractPath).summary.primaryKey, { name: "orderKey" });
  for (const input of [transport, kit, bd]) {
    const { status, calls, stdout, stderr } = runCli(input);
    assert.equal(status, 0, stdout + stderr);
    assert.ok(calls.some(([method, , key]) => method === "PUT" && key === "MY-ID"));
    assert.ok(calls.some(([method, key]) => method === "GET" && key === "MY-ID"));
    assert.ok(calls.some(([method, key]) => method === "DELETE" && key === "MY-ID"));
    assert.ok(calls.every(call => !call.includes("OTHER")));
    const result = JSON.parse(readFileSync(join(dirname(input.contractPath), "result.json"), "utf8"));
    assert.equal(result.summary.cleanup.verified, true);
  }
});

test("ambiguous IDs and unsafe integers stay unverified without targeting a guessed key", async t => {
  const input = contract(t);
  for (const response of [{ id: "A", pkId: "B" }, Number.MAX_SAFE_INTEGER + 1]) {
    const requests = [];
    const result = await runApiTests({ ...input, fetchImpl: async (url, options) => {
      requests.push(options.method);
      if (url.endsWith("/list")) return reply({ records: [], total: 0 });
      return reply(response);
    } });
    assert.equal(result.summary.pass, false);
    assert.equal(result.summary.cleanup.pending, true);
    assert.equal(requests.some(method => ["PUT", "DELETE"].includes(method)), false);
  }
});

test("同毫秒并发负例使用独立业务键，避免前一个反例干扰后一个字段校验", async t => {
  t.mock.method(Date, "now", () => 12000);
  const input = contract(t, {
    operations: { page, create: operations.create, remove: operations.remove },
    models: { createRequest: [...fields, { name: "remark", type: "string", required: true }] },
  });
  const attempts = [];
  let row;
  const result = await runApiTests({ ...input, fetchImpl: async (url, options) => {
    if (url.endsWith("/list")) return reply({ records: row ? [row] : [], total: row ? 1 : 0 });
    if (url.endsWith("/add")) {
      const body = JSON.parse(options.body);
      if (!body.orderNo) return reply(null, 422);
      if (!body.description || !body.remark) {
        attempts.push(body.orderNo);
        return reply(null, 422);
      }
      if (row) return reply(null, 409);
      row = { ...body, id: "our-row" };
      return reply({ id: row.id });
    }
    if (url.endsWith("/our-row")) row = undefined;
    return reply(true);
  } });
  assert.equal(attempts.length, 2);
  assert.equal(new Set(attempts).size, 2);
  assert.ok(attempts.every(key => key.startsWith(result.summary.businessKey)));
  assert.equal(result.summary.cleanup.verified, true);
});
