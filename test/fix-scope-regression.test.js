import test from "node:test";
import assert from "node:assert/strict";
import { linkSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { autoFix } from "../lib/test-audit.js";
import { collectFixTargets } from "../lib/fix-targets.js";
import { createServer } from "../mcp/server.js";

const cli = fileURLToPath(new URL("../bin/wl-skills-test.js", import.meta.url));
const cjs = 'const { test, expect } = require("@playwright/test");\r\n';
const esm = 'import { test, expect } from "@playwright/test";\n';
const invalid = cjs + 'test("orders", async ({page}) => { await page.goto("https://demo.invalid/orders?user=1#top"); await page.waitForTimeout(500); expect("orders").toBe("orders"); });\r\n';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wl-test-fix-scope-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (name, source) => {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
    return path;
  };
  const run = (...args) => spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", timeout: 15000 });
  return { root, write, run, fix: (...args) => run(cli, "fix", "--target", ".", ...args) };
}

test("directory fix leaves project code, other frameworks, generated files and comments untouched", t => {
  const { root, write, run, fix } = fixture(t);
  const business = 'const valid = value => /^PO/.test(value); console.log(valid("PO-123"));\n';
  const src = write("src/orders.js", business);
  const untouched = [
    [src, business],
    [write("dist/orders.spec.js", invalid), invalid],
    [write("src/main.ts", invalid), invalid],
    [write("tests/other.test.js", invalid.replace("@playwright/test", "vitest")), invalid.replace("@playwright/test", "vitest")],
    [write("tests/regexp.spec.ts", esm + business), esm + business],
    [write("tests/mentions.test.ts", "// " + esm + business), "// " + esm + business],
  ];
  const spec = write("tests/orders.spec.cjs", invalid);
  const preview = fix("--dry-run");
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(readFileSync(spec, "utf8"), invalid);
  assert.deepEqual(collectFixTargets(".", { projectRoot: root }).files.length, 4);
  const applied = fix();
  assert.equal(applied.status, 1);
  assert.match(applied.stderr, /T3/);
  for (const [path, source] of untouched) assert.equal(readFileSync(path, "utf8"), source);
  assert.equal(run(src).stdout.trim(), "true");
  const after = readFileSync(spec, "utf8");
  assert.equal(after, invalid.replace('test("orders"', 'test("should orders"')
    .replace('"https://demo.invalid/orders?user=1#top"', 'new URL("/orders?user=1#top", process.env.BASE_URL).href'));
  assert.equal(autoFix(spec).changed, false);
  assert.equal(fix().status, 1, "no new edits must not clear existing audit failures");
  assert.equal(readFileSync(spec, "utf8"), after);
});

test("fixed CommonJS spec executes against a local Playwright stub with exact path and unchanged assertion", t => {
  const { write, run, fix } = fixture(t);
  // Run only synthetic code against a fixture. No browser, remote requests or project scripts.
  write("node_modules/@playwright/test/index.js", `
    const assert = require("node:assert/strict");
    exports.test = (name, body) => {
      assert.equal(name, "should orders");
      return body({ page: {
        goto: async url => assert.equal(url, "https://local.invalid/a%20b?x=1&x=2#row"),
        locator: arg => arg
      } });
    };
    exports.expect = value => ({ toBeVisible: async () => assert.equal(value, "orders") });
  `);
  const source = cjs + '// page.waitForTimeout(55); test("orders")\r\n'
    + 'test("orders", async ({ page }) => {\r\n'
    + '  await page.goto("https://demo.invalid/a%20b?x=1&x=2#row");\r\n'
    + '  await page.waitForTimeout(200);\r\n'
    + '  await expect(page.locator("orders")).toBeVisible();\r\n'
    + '});\r\n';
  const spec = write("tests/basic.spec.cjs", source);
  const result = fix();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const after = readFileSync(spec, "utf8");
  assert.ok(after.includes('// page.waitForTimeout(55); test("orders")\r\n'));
  assert.ok(!after.includes("waitForTimeout(200)"));
  const invoked = run("-e", 'process.env.BASE_URL="https://local.invalid"; require("./tests/basic.spec.cjs")');
  assert.equal(invoked.status, 0, invoked.stderr);
  assert.equal(autoFix(spec).changed, false);
});

test("MCP returns a failed static recheck for a residual assertion even on an empty second plan", async t => {
  const { root, write } = fixture(t);
  write("tests/order.spec.js", invalid);
  const server = createServer({ projectRoot: root });
  for (const count of [1, 0]) {
    const args = { root, target: "tests" };
    const { structuredContent: preview } = await server.callTool("wls_test_fix", args);
    assert.equal(preview.fileCount, count);
    const applied = await server.callTool("wls_test_fix", { ...args, confirm: true, planHash: preview.planHash });
    assert.equal(applied.isError, true);
    assert.equal(applied.structuredContent.errorCode, "fix-recheck-failed");
    assert.equal(applied.structuredContent.staticCheck.pass, false);
    assert.equal(applied.structuredContent.written, count);
    assert.equal(applied.structuredContent.validationStatus, "unverified");
  }
});

test("unsupported shapes, hard links and malformed input never receive speculative edits", t => {
  const { root, write, fix } = fixture(t);
  const source = esm + `
    const hint = '::v-deep .foo { color: red }';
    test("should open", async ({ page }) => {
      await page.goto("https://one.invalid/path");
      await page.goto("https://two.invalid/path");
      await page.waitForTimeout(50);
      expect(page.url()).toBe("https://two.invalid/path");
    });
  `;
  const spec = write("tests/origins.spec.ts", source);
  const malformed = write("tests/invalid.spec.ts", esm + 'test("broken", () => {');
  const original = write("src/fixture.js", invalid);
  linkSync(original, join(root, "tests/hardlink.spec.js"));
  assert.equal(autoFix(spec).changed, false);
  assert.equal(autoFix(malformed).changed, false);
  assert.match(autoFix(malformed).error, /无法安全解析/);
  assert.equal(fix().status, 1);
  assert.equal(readFileSync(spec, "utf8"), source);
  assert.equal(readFileSync(original, "utf8"), invalid);
});

test("unmodified test.only blocks a directory recheck even when another test was repaired", t => {
  const { write, fix } = fixture(t);
  const source = esm + 'test.only("should run", async ({page}) => { await expect(page.locator("main")).toBeVisible(); });\n';
  const focused = write("tests/only.spec.ts", source);
  const ordinary = write("tests/normal.spec.ts", esm + '// test.only("note"); https://sample.invalid/a\n'
    + 'test("order", async ({ page }) => { await expect(page.locator("main")).toBeVisible(); });');
  const result = fix();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /only.spec.ts.*T21/);
  assert.doesNotMatch(result.stderr, /normal.spec.ts/);
  assert.equal(readFileSync(focused, "utf8"), source);
  assert.match(readFileSync(ordinary, "utf8"), /test\("should order"/);
});

test("adding BASE_URL never disguises an existing literal token in the same spec", t => {
  const { write, fix } = fixture(t);
  const spec = write("tests/token.spec.ts", esm + `
    const demoToken = "x123456789012345678901";
    test("should open", async ({ page }) => {
      await page.goto("https://demo.invalid/orders");
      await expect(page.locator("main")).toBeVisible();
    });
  `);
  const result = fix();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /T2/);
  assert.match(readFileSync(spec, "utf8"), /process\.env\.BASE_URL/);
});
