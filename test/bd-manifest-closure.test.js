import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { consumeContract, generateTestCaseMatrix } from "../lib/contract-consumer.js";
import { generateFineGrainedCases } from "../lib/case-fine-gen.js";
import { runApiTests } from "../lib/api-executor.js";
import { buildDummyValue } from "../lib/test-data-factory.js";

// BD 协作清单的关键形态。分页返回业务字段，乐观锁版本只在详情中返回。
function fixture(t, bd = true) {
  const dir = mkdtempSync(join(tmpdir(), "bd-test-bridge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const contractPath = join(dir, "contract.json");
  const fields = ["categoryCode", "categoryName"].map(name => ({ name, type: "string", required: true }));
  const revision = { name: "revision", type: "integer", required: true };
  const pagination = bd ? ["current", "size"] : ["pageNo", "limit"];
  writeFileSync(contractPath, JSON.stringify({
    kind: "wl-api-contract", schemaVersion: 1, source: { mode: bd ? "backend-contract" : "openapi" },
    resource: { entity: "Category" },
    operations: {
      page: { method: "POST", externalPath: "/queryPage", requestModel: "pageRequest" },
      detail: { method: "GET", externalPath: "/getById/{id}" },
      create: { method: "POST", externalPath: "/save", requestModel: "createRequest" },
      update: { method: "PUT", externalPath: "/updateById", requestModel: "updateRequest" },
      remove: { method: "DELETE", externalPath: "/deleteById/{id}" },
    },
    models: {
      pageRequest: [...pagination.map(name => ({ name, type: "integer" })), ...fields],
      createRequest: [...fields, { name: "status", type: "integer", enum: [0, 1], required: true },
        { name: "creator", type: "string", readOnly: true, required: true }],
      updateRequest: [...fields, ...(bd ? [revision] : [])],
    },
    transport: { successCode: 2000, pagination: { requestCurrent: pagination[0], requestSize: pagination[1] } },
  }));
  return contractPath;
}

async function run(t, mode, bd = true) {
  const contractPath = fixture(t, bd);
  let record;
  const updates = [], filters = [], enums = [];
  const reply = (data, status = 200) => Response.json({ code: status === 200 ? 2000 : status, data }, { status });
  const result = await runApiTests({ contractPath, baseUrl: "http://fixture.invalid", strictCode: true,
    fetchImpl: async (input, { method, body }) => {
      const route = new URL(input).pathname.split("/").at(-1);
      const p = JSON.parse(body || "{}");
      if (route === "queryPage") {
        if (p.categoryName) filters.push(p);
        const hit = record && (!p.categoryCode || p.categoryCode === record.categoryCode)
          && (!p.categoryName || p.categoryName === record.categoryName || mode === "ignored");
        const records = hit ? [{ id: record.id, categoryCode: record.categoryCode, categoryName: record.categoryName }] : [];
        return reply({ records, total: records.length });
      }
      if (route === "save") {
        if (typeof p.status === "number" && ![0, 1].includes(p.status)) enums.push(p.status);
        if (!p.categoryCode || !p.categoryName || ![0, 1].includes(p.status) || "creator" in p) return reply(null, 422);
        if (record) return reply(null, 409);
        record = { ...p, id: "A", revision: 0 };
        return reply("A");
      }
      if (route === "updateById") {
        if (!record || p.id !== record.id) return reply(null, 404);
        updates.push(p);
        if (bd && p.revision !== record.revision) return reply(null, 409);
        record = { ...record, ...p, revision: mode === "stale" ? 0 : 1 };
        return reply(true);
      }
      if (!record || route !== "A") return reply(null, 404);
      if (method === "DELETE") { record = null; return reply(true); }
      return reply(mode === "missing" ? { ...record, revision: null } : record);
    } });
  assert.equal(result.summary.cleanup.verified, true);
  assert.equal(record, null);
  return { ...result, updates, filters, enums };
}

test("BD 和通用项目均排除分页参数、只读字段，并仅按声明携带更新版本", async t => {
  for (const bd of [true, false]) {
    const { summary } = consumeContract(fixture(t, bd));
    const cases = generateFineGrainedCases(summary);
    assert.match(cases.find(c => c.dimension === "op-query-combine").title, /categoryCode \+ categoryName/);
    assert.ok(!cases.some(c => c.field === "creator"));
    assert.ok(!generateTestCaseMatrix(summary).some(c => c.name.includes("creator")));
    const result = await run(t, "ok", bd);
    assert.equal(result.summary.pass, true);
    assert.equal(result.filters.length, 1);
    assert.equal(result.updates[0].revision, bd ? 0 : undefined);
    assert.ok(!Object.hasOwn(result.updates[0], "status"), "新增专用字段不能泄漏到更新请求");
    assert.equal(result.summary.dimensionCoverage["field-enum"].executed, 1);
    assert.equal(result.enums.length, 1, "非法枚举探针不能被类型错误的拦截掩盖");
  }
});

test("缺少版本不发更新，回读版本未递增或组合条件未生效均失败", async t => {
  for (const [mode, kind] of [["missing", "update"], ["stale", "detail"], ["ignored", "query-combine"]]) {
    const result = await run(t, mode);
    assert.equal(result.summary.pass, false);
    assert.equal(result.results.find(s => s.kind === kind).status, "fail");
    if (mode === "missing") assert.equal(result.updates.length, 0);
    if (mode === "stale") assert.equal(result.summary.dimensionCoverage["op-update"].passed, 0);
  }
});

test("枚举零值、布尔值与字段类型优先于名字猜测", () => {
  assert.equal(buildDummyValue({ name: "flag", type: "boolean" }), true);
  assert.equal(buildDummyValue({ name: "flag", enum: [{ value: false }] }), false);
  assert.equal(buildDummyValue({ name: "status", enum: [{ code: 0 }] }), 0);
  assert.equal(buildDummyValue({ name: "status", javaType: "Integer" }), 1);
});
