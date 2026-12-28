import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { generateE2eScaffold } from "../lib/e2e-generator.js";

const operations = {
  page: { method: "GET", externalPath: "/api/orders/list" },
  create: { method: "POST", externalPath: "/api/orders/save" },
  remove: { method: "DELETE", externalPath: "/api/orders/remove/{orderId}" },
};
const contract = {
  kind: "wl-api-contract", schemaVersion: 1, resource: { entity: "Order" }, operations,
  models: { createRequest: [{ name: "orderNo", type: "string", required: true }] },
  transport: {
    primaryKey: "orderId",
    responseEnvelope: { successCode: 0, codeField: "status", dataField: "payload", messageField: "info" },
    pagination: { requestCurrent: "page", requestSize: "limit", responseRecords: "payload.rows", responseTotal: "payload.count", maxSize: 2 },
  },
};

function fixture(t, api = contract) {
  const root = mkdtempSync(join(tmpdir(), "wl-e2e-runtime-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "contract.json"), JSON.stringify(api));
  const result = generateE2eScaffold(join(root, "contract.json"), { outputDir: root });
  return { root, result };
}

// 在无浏览器、无真实接口的独立进程中执行完整生成脚本。只替换注册器与请求对象。
function runGenerated(t, scenario) {
  const { root } = fixture(t, scenario === "query" ? {
    ...contract, operations: { ...operations, remove: { method: "DELETE", externalPath: "/api/orders/remove?orderId={orderId}" } },
  } : contract);
  const stub = join(root, "node_modules/@playwright/test");
  mkdirSync(stub, { recursive: true });
  writeFileSync(join(stub, "package.json"), JSON.stringify({ type: "module", exports: "./index.js" }));
  writeFileSync(join(stub, "index.js"), `
    import assert from "node:assert/strict";
    export const test = (name, fn) => globalThis.execute = fn;
    test.describe = (name, fn) => fn();
    test.beforeAll = fn => globalThis.setup = fn;
    test.afterAll = () => {};
    export const expect = (value, msg) => ({toBe: expected => assert.strictEqual(value, expected, msg)});
  `);
  writeFileSync(join(root, "run.mjs"), `
    import assert from "node:assert/strict";
    import { readFileSync, existsSync, writeFileSync } from "node:fs";
    import "./tests/round2-write.spec.js";
    import { RunLedger } from "./support/run-ledger.js";
    import { cleanupLedger } from "./support/cleanup.js";

    const scenario = process.argv[2], calls = [];
    const file = "reports/ledgers/ledger-TSFIXTURE.json";
    const rows = [{orderId:"1"},{orderId:"2"},{orderId:"3"}];
    let created = false, removed = false, retried = false, readsAfterCreate = 0;
    const request = {fetch:async (raw, options) => {
      const url = new URL(raw);
      calls.push([options.method,url.pathname,url.search]);
      assert.equal(options.maxRedirects, 0);
      const reply = (payload, status = 0) => ({ok:()=>true, status:()=>200, json:async () => ({status,payload})});
      if (url.pathname.endsWith("/list")) {
        assert.equal(options.method, "GET");
        assert.equal(options.data, undefined);
        assert.equal(url.searchParams.get("limit"), "2");
        if (scenario==="partial") return reply({rows:[], count:1});
        const start = (Number(url.searchParams.get("page"))-1)*2;
        if (created && start === 0 && ++readsAfterCreate > 1 && scenario==="reuse") rows.at(-1).orderNo = "other-run";
        return reply({rows:rows.slice(start,start+2), count:rows.length});
      }
      if (url.pathname.endsWith("/save")) {
        assert.equal(options.method,"POST");
        assert.equal(JSON.parse(readFileSync(file)).status,"unverified");
        assert.equal(options.data.orderNo, "AT_TSFIXTURE");
        created = true;
        if (scenario==="existing") return reply({orderId:"3"});
        if (scenario==="timeout") throw new Error("connection lost after send");
        rows.push({orderId:"961",orderNo:scenario==="foreign"?"another":options.data.orderNo});
        return reply({orderId:"961"});
      }
      assert.equal(url.pathname + url.search,scenario === "query" ? "/api/orders/remove?orderId=961" : "/api/orders/remove/961");
      assert.equal(options.method,"DELETE");
      removed = true;
      if (scenario==="remains") rows.at(-1).orderNo = undefined;
      else if (scenario==="retry" && !retried) throw new Error("temporary outage");
      else rows.pop();
      return reply(true);
    }};
    let error = null;
    try {
      globalThis.setup();
      await globalThis.execute({request},{attach:()=>{}});
    } catch (e) { error=e.message; }
    const first = existsSync(file) && JSON.parse(readFileSync(file));
    if (scenario==="retry") {
      const tampered = structuredClone(first);
      tampered.entries[0].cleanup.path += "1";
      writeFileSync(file, JSON.stringify(tampered));
      assert.throws(()=>RunLedger.load(file), /主键/);
      writeFileSync(file, JSON.stringify(first));
      retried = true;
      await cleanupLedger(request, "synthetic", RunLedger.load(file));
    }
    console.log(JSON.stringify({created,removed,first,error,calls,ledger:existsSync(file)&&JSON.parse(readFileSync(file))}));
  `);
  const child = spawnSync(process.execPath, ["run.mjs", scenario], {
    cwd: root, encoding: "utf8", timeout: 10000,
    env: { E2E_TOKEN: "synthetic", E2E_ENABLE_WRITE: "1", E2E_WRITE_CONFIRM: "WL_E2E_SIT_CONFIRM", E2E_RUN_ID: "TSFIXTURE" },
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test("E2E 生成物使用契约的零成功码、分页、主键及信封，清理后再按主键复查", t => {
  const r = runGenerated(t, "good");
  assert.equal(r.error, null);
  assert.equal(r.ledger.status, "clean");
  assert.equal(r.ledger.entries[0].recordId, "961");
  assert.equal(r.ledger.entries[0].cleanupStatus, "done");
  assert.deepEqual(r.calls.at(-1), ["GET", "/api/orders/list", "?page=2&limit=2"]);
});

for (const [scenario, message] of [
  ["existing", /存量主键/], ["foreign", /归属/], ["partial", /完整分页/], ["timeout", /connection lost/],
]) test("E2E 归属证据不足不允许清理或误报干净 — " + scenario, t => {
  const r = runGenerated(t, scenario);
  assert.match(r.error, message);
  assert.equal(r.removed, false);
  if (scenario === "partial") assert.equal(r.created, false);
  else assert.equal(r.ledger.status, "unverified");
});

test("E2E 请求删除成功但记录还在，无业务备注也不能通过", t => {
  const r = runGenerated(t, "remains");
  assert.match(r.error, /清理后仍存在主键 961/);
  assert.equal(r.ledger.status, "cleanup-failed");
  assert.equal(r.ledger.entries[0].cleanupStatus, "failed");
});

test("E2E 确认创建后记录被其他任务替换，不得按旧主键误删", t => {
  const r = runGenerated(t, "reuse");
  assert.match(r.error, /归属变化/);
  assert.equal(r.removed, false);
  assert.equal(r.ledger.status, "cleanup-failed");
});

test("E2E 恢复清理再次验证归属与目标，篡改路径不能恢复", t => {
  const r = runGenerated(t, "retry");
  assert.match(r.error, /temporary outage/);
  assert.equal(r.first.status, "cleanup-failed");
  assert.equal(r.ledger.status, "clean");
});

test("E2E 自定义主键查询参数与路径主键同样可清理，不能放开无关字段或多处占位", t => {
  const r = runGenerated(t, "query");
  assert.equal(r.error, null);
  assert.equal(r.ledger.status, "clean");
  assert.deepEqual(r.calls.filter(c => c[0] === "DELETE"), [["DELETE","/api/orders/remove","?orderId=961"]]);
  for (const path of ["?owner={orderId}", "?id=1&id={id}", "/{other}/{orderId}", "/{orderId}?id={id}", "?orderId={owner}"]) {
    const {result} = fixture(t, { ...contract, operations: { ...operations, remove: { method:"DELETE", externalPath:"/api/orders/remove" + path } } });
    assert.ok(result.warnings.some(w => w.includes("主键")), path);
  }
});

test("E2E 查询或新增仍有未绑定的路径参数时暂停写入", t => {
  for (const key of ["page","create"]) {
    const { result } = fixture(t, { ...contract, operations: { ...operations,
      [key]: { ...operations[key], externalPath: "/api/{tenant}/" + key } } });
    assert.ok(result.warnings.some(w => w.includes("ROUND2")), key);
  }
});

test("E2E 缺少限定主键的删除契约时不可发起真实写入", t => {
  const {root, result} = fixture(t, { ...contract, operations: { ...operations, remove: { method: "DELETE", externalPath: "/api/orders/all" } } });
  assert.ok(result.warnings.some(w => w.includes("主键")));
  assert.match(readFileSync(join(root,"tests/round2-write.spec.js"), "utf8"), /test\.describe\.skip\(/);
});

test("E2E 只读监听先拦截未声明写入，首屏异常不被后续成功掩盖", async t => {
  const { root } = fixture(t);
  const { monitorPage } = await import(pathToFileURL(join(root,"support/network-monitor.js")));
  const page = new EventEmitter();
  let handler;
  page.context = () => ({route: async (_, fn) => { handler = fn; }});
  page.waitForLoadState = async () => {};
  const monitor = await monitorPage(page);
  const request = (method, path) => ({method:()=>method, url:()=>"http://localhost:8080" + path});
  for (const [method,path] of [["POST","/api/orders/create"],["PUT","/extra"],["DELETE","/api/orders/1"],["POST","/other/save"]]) {
    let sent = false, blocked = false;
    await handler({request:()=>request(method,path),abort:()=>{blocked=true;},continue:()=>{sent=true;}});
    assert.ok(blocked && !sent);
  }
  for (const code of [5000,0]) {
    const req = request("GET","/api/orders/list");
    page.emit("request",req);
    page.emit("response",{request:()=>req,status:()=>200,json:async()=>({status:code})});
  }
  await assert.rejects(monitor.assertClean("orders"), error => /只读套件/.test(error.message) && /5000/.test(error.message));
  assert.deepEqual(monitor.observed.map(r=>r.code),[5000,0]);
});
