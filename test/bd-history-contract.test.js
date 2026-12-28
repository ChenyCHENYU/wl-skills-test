import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { consumeContract, generateTestCaseMatrix } from "../lib/contract-consumer.js";
import { validateContractFile } from "../lib/contract-validate.js";
import { generateFineGrainedCases } from "../lib/case-fine-gen.js";
import { diffContracts } from "../lib/contract-diff.js";
import { generateE2eScaffold } from "../lib/e2e-generator.js";
import { generatePlaywrightScript } from "../lib/playwright-generator.js";
import { generateJmeterScript } from "../lib/jmeter-generator.js";
import { runApiTests } from "../lib/api-executor.js";
import { buildDummyValue } from "../lib/test-data-factory.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "test-bd-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return (data, name = "wl-contract.json") => {
    const path = join(root, name);
    writeFileSync(path, JSON.stringify(data));
    return path;
  };
}

const bd = {
  schemaVersion: 1, rootPackage: "com.example", database: "mysql", module: "orders",
  entity: { name: "Report" }, fields: [{ name: "weight", javaType: "BigDecimal", nullable: true }],
  api: { requestPath: "reports", externalBasePath: "/reports" },
};
const snapshot = { ...bd, generation: { schemaSnapshot: "tables.tsv" } };

test("BD 数据库镜像及只读 GET 投影不推测标准 CRUD，所有执行入口都在请求前停止", async t => {
  const write = fixture(t);
  let calls = 0;
  for (const input of [
    { ...bd, contractKind: "integration-projection", operations: [{ method: "GET", path: "/reports/month" }] },
    { ...bd, contractKind: "schema-mirror", api: { implemented: true, exposure: "inbound-command" } },
    { ...bd, api: { ...bd.api, implemented: false } },
    { ...bd, completion: { businessWrites: false } },
    { ...snapshot, migration: { sourceVersions: ["v1", "v2"] } },
    { ...snapshot, fields: [{ name: "tag", queryMode: "exact" }] },
    { ...snapshot, fields: [{ name: "tag", businessKeyPart: true }] },
    { ...bd, schemaVersion: 2, omsFields: [["weight", "DECIMAL(10,3)", true, "测量值"]] },
  ]) {
    const file = write(input);
    const { summary } = consumeContract(file);
    assert.equal(summary.apiFactsStatus, "review-only");
    assert.deepEqual(summary.operations, []);
    assert.equal(validateContractFile(file).valid, false);
    const matrix = generateTestCaseMatrix(summary);
    assert.ok(matrix.length && matrix.every(c => !c.path && !c.method && c.autoExec === false));
    assert.ok(generateFineGrainedCases(summary).every(c => !c.autoExec));
    if (input.operations) assert.match(matrix[0].name, /GET \/reports\/month/);
    const result = await runApiTests({ contractPath: file, fetchImpl: () => { calls++; throw Error("unexpected"); } });
    assert.match(result.error, /仅供人工核对.*wl-api-contract/);
    for (const generate of [generateE2eScaffold, generatePlaywrightScript, generateJmeterScript]) {
      assert.throws(() => generate(file), /仅供人工核对/);
    }
    const linked = write({ page: "汇总", mode: "LIST", dir: "/reports", apiContract: "./wl-contract.json" }, "page-spec.json");
    assert.throws(() => consumeContract(linked), /仅供人工核对/);
  }
  assert.equal(calls, 0);
});

test("历史 CRUD、标准快照及显式 API 保留原有执行能力", t => {
  const write = fixture(t);
  for (const data of [bd, snapshot, { ...snapshot, contractKind: "crud" }]) {
    const path = write(data);
    assert.equal(validateContractFile(path).valid, true);
    assert.equal(consumeContract(path).summary.operations.find(op => op.key === "create").externalPath, "/reports/save");
  }
  const explicit = write({ kind: "wl-api-contract", schemaVersion: 1, resource: { entity: "Total" },
    operations: { monthly: { method: "GET", externalPath: "/reports/month" } } });
  const { summary } = consumeContract(explicit);
  assert.deepEqual(summary.operations.map(op => op.key), ["monthly"]);
  assert.equal(validateContractFile(explicit).valid, true);
});

test("重量投影按显式单位、精度和空值约定生成人工用例，识别字段变更并给出可执行的下一步", t => {
  const write = fixture(t);
  const info = (unit, digits) => ({ ...bd, contractKind: "schema-mirror", operations: [
    { method: "POST", path: "/batch", requestFields: [
      { name: "materials[].weight", unit, type: "number", constraints: { fractionDigits: digits } },
    ] },
  ] });
  const before = write(info("kg", 3), "before.json");
  const after = write(info("t", 6));
  const { summary } = consumeContract(after);
  assert.match(generateTestCaseMatrix(summary)[0].description, /materials.* t .*6 位小数/);
  const fine = generateFineGrainedCases(summary);
  assert.ok(fine.some(c => c.field === "weight" && /未传.*null.*0/.test(c.steps)));
  assert.ok(fine.every(c => !c.autoExec));
  const diff = diffContracts(before, after);
  assert.match(diff.markdown, /单位 kg→t.*小数位 3→6/);
  assert.doesNotMatch(diff.markdown, /run-api/);
  assert.equal(diff.affected.rerunCases.length, 1);
});

test("逐行按显式响应模型核查空值、缺列及小数精度，允许真实零值和未声明精度的项目", async t => {
  const write = fixture(t);
  const check = async (second, field) => {
    const contractPath = write({ kind: "wl-api-contract", schemaVersion: 1, resource: { entity: "Gauge" },
      operations: { page: { method: "POST", externalPath: "/readings", responseModel: "GaugeRows" } },
      models: { GaugeRows: [{ name: "reading", type: "number", required: true, ...field }],
        createRequest: [{ name: "reading", type: "number", constraints: { fractionDigits: 0 } }] } });
    return runApiTests({ contractPath, fetchImpl: async () =>
      Response.json({ code: 2000, data: { records: [{ reading: 0 }, second], total: 2 } }) });
  };
  const field = { nullable: false, constraints: { fractionDigits: 6 } };
  for (const reading of [null, false, "", 0.0000001, "1.2345678", undefined]) {
    const result = await check({ reading }, field);
    assert.equal(result.summary.pass, false);
    assert.match(result.results[0].reason, /reading.*第 2 行/);
  }
  for (const reading of [0, "0.000", 1e-6, 9999.999999, "100e-7"]) {
    assert.equal((await check({ reading }, field)).summary.pass, true);
  }
  assert.equal((await check({ reading: null }, { ...field, nullable: true })).summary.pass, true);
  assert.equal((await check({ reading: 1e-7 }, {})).summary.pass, true);
  assert.equal(buildDummyValue({ name: "count", type: "number", constraints: { fractionDigits: 0 } }), 1);
});

test("空库首屏不掩盖写后精度错误，详情与列表分别遵循各自的数值约定", async t => {
  const write = fixture(t);
  const reading = (digits) => [{ name: "reading", type: "number", required: true, constraints: { fractionDigits: digits } }];
  const path = write({ kind: "wl-api-contract", schemaVersion: 1, resource: { entity: "Meter" },
    operations: {
      page: { method: "POST", externalPath: "/list", responseModel: "ListRows" },
      detail: { method: "GET", externalPath: "/get/{id}", responseModel: "Details" },
      create: { method: "POST", externalPath: "/add" },
      remove: { method: "DELETE", externalPath: "/remove/{id}" },
    }, models: { ListRows: reading(2), Details: reading(3), createRequest: [{ name: "orderNo", type: "string", required: true }] } });
  const reply = (data, status = 200) => Response.json({ code: status === 200 ? 2000 : status, data }, { status });
  for (const [page, detail, failure] of [[1.23, 1.234, null], [1.234, 1.234, "readback"], [1.23, 1.2345, "detail"]]) {
    let row;
    const result = await runApiTests({ contractPath: path, fetchImpl: async (url, { method, body }) => {
      const route = new URL(url).pathname;
      if (route === "/list") return reply({ records: row ? [{ ...row, reading: page }] : [], total: row ? 1 : 0 });
      if (route === "/add") {
        if (!JSON.parse(body).orderNo) return reply(null, 422);
        if (row) return reply(null, 409);
        row = { ...JSON.parse(body), id: "A" };
        return reply("A");
      }
      if (!row || !route.endsWith("/A")) return reply(null, 404);
      if (method === "DELETE") { row = null; return reply(true); }
      return reply({ ...row, reading: detail });
    } });
    assert.equal(row, null);
    assert.equal(result.summary.cleanup.verified, true);
    assert.equal(result.summary.pass, failure === null);
    if (failure) assert.match(result.results.find(r => r.kind === failure).reason, /reading/);
  }
});
