/**
 * api-executor.js — 深度 API 接口测试执行器（v0.9.0）
 *
 * 从契约构建执行 DAG（前置失败级联 skip + 原因标注），每步四层断言：
 *   L1 成功码（HTTP < 400 且 业务码 = 契约 successCode）
 *   L2 结构（records 数组 / total 数值 / 契约声明字段存在且类型匹配）
 *   L3 数据正确性（写后读回字段级比对、清理后复查不存在）
 *   L4 负例与安全（必填缺失/类型错误/超长必须被拒、重复提交、无权限 token 必须被拒）
 *
 * DAG: smoke-page → create → read-back → update → detail
 *      → neg-required → neg-type → neg-length → duplicate
 *      → perm-page/detail(perm-create/remove 可选探针) → pagination-bound
 *      → remove → verify-gone
 *
 * 其他能力：
 * - 自播种：列表无数据时由 create 产生种子记录供后续步骤使用
 * - 零污染：所有 create（含重复提交意外成功）登记清理，remove 后复查不存在
 * - 契约漂移：响应实际字段 vs 契约 models 全量 diff（missing/extra/typeMismatch）
 * - 报文快照：请求/响应体（截断）进 JSON 报告，失败可回溯
 * - 字典注入：--dict-file 提供枚举字段真实合法值
 */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { consumeContract, assertApiFacts, createInputs, queryFilters } from "./contract-consumer.js";
import { buildDummyValue, enumOptions, outsideEnum } from "./test-data-factory.js";
import { declaredJsType, isNumericField } from "./shared/types.js";
import { normalizeAuthHeader, escapeMdCell } from "./shared/utils.js";
import { SMOKE_PASS_RATE } from "./shared/thresholds.js";
import { loginForToken } from "./auth.js";
import { validateContractFile } from "./contract-validate.js";

// ── 工具 ───────────────────────────────────────
function truncateStr(s, n = 400) {
  const str = typeof s === "string" ? s : JSON.stringify(s);
  return str.length > n ? str.slice(0, n) + "…(截断)" : str;
}

const ID_KEYS = ["id", "Id", "ID", "pkId", "uuid", "pk", "guid"];
const objectRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);

function extractId(record, primaryKey) {
  // 无主键时不能拿名称、外键或任意相等的值代替。超出 JS 精度的主键要求服务传字符串。
  let id = record;
  if (objectRecord(record)) {
    const keys = primaryKey ? [primaryKey] : ID_KEYS.filter(key => Object.hasOwn(record, key));
    if (keys.length !== 1 || !Object.hasOwn(record, keys[0])) return null;
    id = record[keys[0]];
  }
  if (Number.isSafeInteger(id)) return String(id);
  return typeof id === "string" && id.length && id.trim() === id && id !== "." && id !== ".." ? id : null;
}

function readField(value, path) {
  if (typeof path !== "string") return undefined;
  for (const key of path.split(".")) {
    if (!objectRecord(value) || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

// 统一解析后再做断言。保留缺失、错误类型与合法空数组之间的区别。
function readPage(r, pagination) {
  const recordsPath = pagination.responseRecords || pagination.recordsPath;
  const totalPath = pagination.responseTotal || pagination.totalPath;
  const data = r.json?.data;
  const valueAt = path => readField(r.json, path) ?? readField(data, path);
  const records = recordsPath ? valueAt(recordsPath)
    : Array.isArray(data) ? data : data?.records ?? r.json?.records;
  const total = totalPath ? valueAt(totalPath) : data?.total ?? r.json?.total;
  const valid = Array.isArray(records) && records.every(objectRecord) &&
    Number.isSafeInteger(total) && total >= records.length;
  return { r, records, total, valid };
}

// 契约声明的"记录字段"（漂移检测基准；kit 优先 listResponse 类模型，bd 用全字段）
function declaredRecordFields(summary, operation) {
  const response = summary.operationModels?.[operation];
  if (response?.responseModel) return response.responseFields;
  if (summary.fields?.listResponse) return summary.fields.listResponse;
  if (summary.fields?.pageResponse) return summary.fields.pageResponse;
  if (summary.fields?.record) return summary.fields.record;
  if (Array.isArray(summary.fields)) return summary.fields;
  if (summary.fields?.createRequest) return summary.fields.createRequest;
  return [];
}

// 检查数值本身的有效小数位。兼容十进制字符串和科学计数法，避免 Number("")、Number(false) 变成 0。
function decimalPlaces(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const parts = /^[-+]?(\d+)(?:\.(\d+))?(?:[eE]([-+]?\d+))?$/.exec(String(value).trim());
  if (!parts || !Number.isFinite(Number(value))) return null;
  const decimals = parts[2] || "";
  const digits = parts[1] + decimals;
  if (!/[1-9]/.test(digits)) return 0;
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  return Math.max(0, decimals.length - Number(parts[3] || 0) - (digits.length - end));
}

// declaredJsType 统一取自 lib/shared/types.js（生成/执行同一分类口径）
function actualJsType(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return "number";
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "string") return "string";
  if (Array.isArray(v)) return "array";
  return "object";
}

const AUDIT_FIELDS = /^(create_?time|update_?time|creator|updater|create_?by|update_?by|deleted|revision|tenant_?id|version)$/i;

/**
 * 执行深度 API 接口测试
 * @param {object} options
 *   baseUrl / contractPath / token / timeout(10s)
 *   readOnly — 仅运行契约明确的列表与详情查询，禁用全部写入及清理探针
 *   noPermToken — 无权限账号 token（启用权限验证步骤）
 *   permWriteProbe — 允许对写操作做权限探针（意外成功会自动清理）
 *   lenientCoercion — 类型负例被后端宽恕时记 warn 而非 fail
 *   dictFile — 字典 JSON 文件路径（{字段名/字典码: [合法值]}）
 */
export async function runApiTests(options = {}) {
  if (options.readOnly !== undefined && typeof options.readOnly !== "boolean") {
    return { error: "readOnly 必须使用布尔值，本次未发送请求", errorCode: "INVALID_READ_ONLY" };
  }
  const result = await executeApiTests(options);
  return options.readOnly ? { ...result, readOnly: true } : result;
}

// All state, including authentication and cleanup deadlines, belongs to one run.
async function executeApiTests(options) {
  const plan = prepareApiRun(options);
  if (plan.error) return plan;
  const timing = {
    requestTimeout: Math.max(1000, Number(options.timeout) || 10000),
    durationBudget: Math.max(30_000, Number(options.maxDurationMs) || 10 * 60 * 1000),
    cleanupDeadline: Infinity,
  };
  const session = await connectApi(options, plan, timing);
  if (session.error) return session;
  const policy = responsePolicy(plan, options.strictCode);
  const suite = buildApiSuite(options, plan, session, policy, timing);
  const execution = await runSteps(suite.steps, timing);
  return summarizeApiRun(plan, suite, execution, session.authSummary(), options);
}

function selectQueries(summary) {
  // 先裁剪实际执行范围，再派生写字段和 DAG。只隐藏新增按钮仍会留下负例和不存在主键写探针。
  const queries = summary.operations.filter(op => op.key === "page" || op.key === "detail");
  const writes = summary.operations.filter(op => ["create", "update", "remove"].includes(op.key));
  const unsafe = queries.some(op =>
    !(op.method === "GET" || (op.method === "POST" && op.key === "page")) ||
    writes.some(write => write.method === op.method && write.externalPath.split("?")[0] === op.externalPath.split("?")[0]));
  if (!queries.length || unsafe) {
    return { error: "只读检查需要明确的 page（GET 或 POST）或 detail（GET），查询地址不能与同方法的写入操作重叠。本次未发送请求。", errorCode: "READ_ONLY_QUERY_REQUIRED" };
  }
  return { queries };
}

function checkCleanupScope(opByKey, primaryKey, createFields, requireScopedCleanup) {
  const removalPath = opByKey.remove?.externalPath;
  if (removalPath) {
    const [pathname, query = ""] = removalPath.split(/\?(.*)/s);
    const keys = new Set(["id", "pkId", primaryKey]);
    const params = [...new URLSearchParams(query)].filter(([key]) => keys.has(key));
    const scoped = /\/\{id\}$/.test(pathname) ? !params.length
      : params.length === 1 && query.split("&").includes(params[0][0] + "={id}");
    if (!scoped || removalPath.includes("#") || (removalPath.match(/\{/g) || []).length !== 1) {
      return { error: "remove 必须通过路径段或唯一的主键查询参数指定单条记录，已阻止未限定主键的删除", errorCode: "UNSCOPED_REMOVE" };
    }
  }
  if (requireScopedCleanup && opByKey.create && (!opByKey.remove || !opByKey.page || !createFields.length)) {
    const missing = [!opByKey.remove && "按主键删除（remove）", !opByKey.page && "列表复查（page）", !createFields.length && "可读回比对的新增字段"].filter(Boolean);
    return { error: "无法核验并清理新增记录，本次未发送请求。请补齐契约中的" + missing.join("、") + "，或提供只读契约。", errorCode: "MCP_CLEANUP_REQUIRED" };
  }
  return null;
}

function readApiContract(contractPath, validateInputPath, readOnly) {
  if (!contractPath) return { error: "需要 contractPath 参数" };

  // 契约前置校验（error 级直接拒跑——契约写错不该跑到一半才炸且被误诊为服务问题）
  const validation = validateContractFile(contractPath, { validateInputPath });
  if (!validation.valid) {
    return {
      error: `契约校验未通过（${validation.findings.filter((f) => f.severity === "error").length} 项错误）:\n${validation.findings.filter((f) => f.severity === "error").map((f) => `  - ${f.message}`).join("\n")}`,
    };
  }

  const checkedFiles = new Set();
  const result = consumeContract(contractPath, { _readFiles: checkedFiles, validateInputPath });
  let summary = result.summary;
  try { assertApiFacts(summary); } catch (error) { return { error: error.message }; }
  if (readOnly) {
    const selection = selectQueries(summary);
    if (selection.error) return selection;
    summary = { ...summary, operations: selection.queries };
  }
  return { summary, checkedFiles };
}

function readDictionary(dictFile, checkedFiles) {
  // 字典注入（枚举字段真实合法值；统一 BOM 剥离 + 结构错误 fail-fast）
  let dict = null;
  if (dictFile) {
    try {
      dict = JSON.parse(readFileSync(dictFile, "utf-8").replace(/^\uFEFF/, ""));
      checkedFiles.add(resolve(dictFile));
    } catch {
      return { error: `字典文件解析失败: ${dictFile}` };
    }
    if (!objectRecord(dict)) {
      return { error: `字典文件结构无效（应为 {字典码: [合法值]}）: ${dictFile}` };
    }
  }
  return { dict };
}

function prepareApiRun({ contractPath, readOnly, dictFile, validateDestination, validateInputPath, requireScopedCleanup = true }) {
  const contract = readApiContract(contractPath, validateInputPath, readOnly);
  if (contract.error) return contract;
  const { summary, checkedFiles } = contract;
  if (validateDestination) {
    for (const { externalPath, method } of summary.operations || []) validateDestination(externalPath, method);
  }
  const transport = summary.transport || {};
  const { primaryKey, writable: createFields } = createInputs(summary);
  const recordId = value => extractId(value, primaryKey);
  const opByKey = Object.fromEntries((summary.operations || []).map(op => [op.key,
    { ...op, method: op.method?.toUpperCase(), externalPath: op.externalPath.replace(/\{([\w-]+)\}/g, (token, key) =>
      key === primaryKey || key === "pkId" ? "{id}" : token) }]));
  if (readOnly && opByKey.detail && (!opByKey.page || !opByKey.detail.externalPath.includes("{id}"))) {
    return { error: "只读详情需要从 page 取得真实主键，并在 detail 中声明主键占位符。本次未发送请求。", errorCode: "READ_ONLY_QUERY_REQUIRED" };
  }
  const cleanupIssue = checkCleanupScope(opByKey, primaryKey, createFields, requireScopedCleanup);
  if (cleanupIssue) return cleanupIssue;

  const envelope = transport.responseEnvelope || {};
  const pagination = transport.paginationConfig || {};
  const successCode = transport.successCode ?? envelope.successCode ?? 2000;
  const maxSize = Math.max(1, Number(transport.maxSize) || 200);

  const dictionary = readDictionary(dictFile, checkedFiles);
  if (dictionary.error) return dictionary;
  const { dict } = dictionary;
  return { summary, checkedFiles, dict, transport, envelope, pagination, successCode, maxSize,
    primaryKey, createFields, recordId, opByKey };
}

const authExpired = r => r.status === 401 || Number(r.json?.code) === 401;

// Only queries may retry. A missing response or a 401 never replays a write.
async function connectApi(options, { envelope, successCode }, timing) {
  const { baseUrl = "http://localhost:8080", token, auth, readOnly, fetchImpl = globalThis.fetch,
    includeSnapshotBodies = true } = options;
  const { requestTimeout } = timing;
  // ── 认证适配：无 token 自动登录；401 自动重登重试一次 ──
  let activeToken = token;
  let authNotice = null;
  const relogin = async () => {
    const remaining = timing.cleanupDeadline - Date.now();
    if (remaining <= 0) return null;
    const t = await loginForToken({ baseUrl, successCode, ...(auth || {}), fetchImpl,
      ...(Number.isFinite(remaining) ? { timeout: Math.min(auth?.timeout ?? 15000, remaining) } : {}),
    });
    if (typeof t !== "string") {
      authNotice = t.error;
      return null;
    }
    activeToken = t;
    return t;
  };
  if (!activeToken && auth && auth.username && auth.password) {
    const t = await relogin();
    if (t === null && authNotice) {
      return { error: `自动登录失败: ${authNotice}` };
    }
  }

  // ── HTTP 封装（超时 + 快照 + 401 重登重试）─────────
  const http = async (path, { method = "GET", body, useToken, extraHeaders = {} } = {}) => {
    const timeLeft = Math.min(requestTimeout, timing.cleanupDeadline - Date.now());
    if (timeLeft <= 0) return { ok: false, status: 0, json: null, durationMs: 0, error: "清理专用时限已用完" };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeLeft);
    const effectiveToken = useToken !== undefined ? useToken : activeToken;
    const headers = { "Content-Type": "application/json", ...extraHeaders };
    if (effectiveToken) {
      headers["Authorization"] = normalizeAuthHeader(effectiveToken);
    }
    const url = path.startsWith("http") ? path : `${baseUrl}${path}`;
    const started = Date.now();
    try {
      const res = await fetchImpl(url, {
        method,
        ...(readOnly ? { redirect: "error" } : {}),
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
        if (objectRecord(json) && envelope.codeField) {
          json = { ...json, code: readField(json, envelope.codeField),
            message: readField(json, envelope.messageField || "message"),
            data: readField(json, envelope.dataField || "data") };
        }
      } catch {
        // 非 JSON 由状态码兜底
      }
      return {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        json,
        durationMs: Date.now() - started,
        snapshot: { url: includeSnapshotBodies ? url : url.split("?")[0], method, httpStatus: res.status,
          ...(includeSnapshotBodies ? { requestBody: body !== undefined ? truncateStr(body) : undefined, responseBody: truncateStr(text) } : {}) },
      };
    } catch (e) {
      return {
        ok: false,
        status: 0,
        json: null,
        durationMs: Date.now() - started,
        error: e.name === "AbortError" ? `超时 (${timeLeft}ms)` : e.message,
        snapshot: { url: includeSnapshotBodies ? url : url.split("?")[0], method, error: e.message,
          ...(includeSnapshotBodies && body !== undefined ? { requestBody: truncateStr(body) } : {}) },
      };
    } finally {
      clearTimeout(timer);
    }
  };
  // 登录刷新和网络重试仅用于读取操作，不向权限探针注入正常账号。
  // 只重试传输层错误（status=0），业务失败/HTTP 4xx/5xx 原样返回。
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const queryWithRetry = async (path, opts = {}) => {
    let r = await http(path, opts);
    if (!["GET", "POST"].includes(opts.method)) return r;
    if (opts.useToken === undefined && auth?.username && auth?.password && authExpired(r) && await relogin()) {
      r = await http(path, opts);
    }
    for (let attempt = 1; attempt <= 2 && r.status === 0 && timing.cleanupDeadline === Infinity; attempt++) {
      await sleep(300 * attempt + Math.floor(Math.random() * 200));
      r = await http(path, opts);
    }
    return r;
  };

  // ── 断言收集器 ─────────────────────────────
  function authSummary() {
    return auth ? { mode: activeToken && !token ? "auto-login" : "token+relogin", notice: authNotice } : undefined;
  }
  return { http, queryWithRetry, authSummary };
}

function responsePolicy({ successCode, transport }, strictCode = false) {
  const isSuccess = r => r.ok && (r.status === 204 && !strictCode ||
    objectRecord(r.json) && (String(r.json.code) === String(successCode) ||
      !strictCode && [0, 200, undefined].includes(r.json.code)));

  const SOFT_FAIL_HINT = /(异常|失败|错误|不存在|已存在|重复提交|超时|禁止|拒绝|无效|非法|回滚|\b(?:failed|failure|error|denied|rollback)\b)/i;
  const softFailed = r => isSuccess(r) && (r.json?.success === false || r.json?.ok === false ||
    r.json?.data === false || Boolean(r.json?.error) || SOFT_FAIL_HINT.test(String(r.json?.message ?? r.json?.msg ?? "")));
  const succeeded = r => isSuccess(r) && !softFailed(r);
  const assertNoSoftFailure = (entry, r, opLabel) => {
    if (softFailed(r)) {
      assert(
        entry,
        `${opLabel} 无异常提示（软失败检出）`,
        false,
        `code=${r.json?.code} 报成功但 message="${r.json?.message}"——业务码与实际结果矛盾（吞异常/半成功），不得按通过处理`,
      );
      return false;
    }
    return true;
  };
  // 拒绝必须与探针目的相关。网关异常、登录失效、页面不存在不能证明字段校验有效。
  const businessCode = (r, codes) => r.ok && !isSuccess(r) && codes.some(c => String(c) === String(r.json?.code));
  const configured = (key, defaults) => Array.isArray(transport[key]) ? transport[key] : defaults;
  const permissionCodes = configured("permissionDeniedCodes", [403, 4003]);
  const validationCodes = configured("validationErrorCodes", [400, 409, 422, 4000, 4004]);
  const denied = r => r.status === 403 || businessCode(r, permissionCodes);
  const refused = r => !denied(r) && ![401, 4001].includes(Number(r.json?.code)) &&
    ([400, 409, 422].includes(r.status) || businessCode(r, validationCodes));
  const notFound = r => [404, 410].includes(r.status) || businessCode(r, configured("notFoundCodes", [404, 4004]));
  const responseInfo = r => "HTTP=" + r.status + " code=" + (r.json?.code ?? "-");
  // 负例/权限/幂等步骤遇到网络错误时标记 error（而非误判为"拒绝"）
  const guardTransport = (entry, r) => {
    if (r.status === 0) {
      entry.status = "error";
      entry.reason = `网络错误: ${r.error || "无响应"}`;
      return false;
    }
    return true;
  };

  function guardNegative(entry, r) {
    if (!guardTransport(entry, r)) return false;
    if (entry.kind === "negative" && refused(r)) {
      const declared = configured("validationErrorCodes", []).some(code => String(code) === String(r.json?.code));
      const conflict = r.status === 409 || Number(r.json?.code) === 409;
      if ((!declared && conflict) || /重复|唯一约束|已存在|\b(?:duplicate|conflict|already exists)\b/iu.test(r.json?.message || r.json?.msg || "")) {
        assert(entry, "字段校验未被业务键冲突掩盖", false, responseInfo(r));
        return false;
      }
    }
    if (refused(r) || succeeded(r)) return true;
    assert(entry, "收到可判定的业务响应", false, responseInfo(r));
    return false;
  }

  return { isSuccess, softFailed, succeeded, assertNoSoftFailure, denied, refused, notFound,
    responseInfo, guardTransport, guardNegative };
}

// 失败诊断映射：按步骤类别 + 失败内容给出「下一步动作」（报告/摘要/MCP 均带出）
function diagnose(kind, reason, entry) {
  if (/字段校验.*冲突/.test(reason ?? "")) return "先核对业务键、唯一约束和冲突响应。请用独立的业务键复测该字段，当前响应无法证明校验是否生效。";
  if (/未登记/.test(reason ?? "")) return "核对重复提交和并发响应对应的实际落库记录。未登记的主键仅提示核对，不自动删除。";
  if (/归属|存量主键/.test(reason ?? "")) return "请按本次业务键核对记录归属。不要根据返回的主键直接修改或删除存量数据。";
  if (/软失败/.test(reason ?? "")) {
    return "业务码报成功但 message 提示异常（吞异常/半成功）：转后端定位——该请求大概率未真正生效，确认事务是否回滚、异常是否被 catch 后继续返回成功码";
  }
  if (entry?.httpStatus === 401 || Number(entry?.responseCode) === 401 || /401|token|认证/i.test(reason)) {
    if (["create", "update", "remove", "negative", "duplicate", "duplicate-concurrent"].includes(kind)) {
      return "认证失败，写请求未自动重放。请按本轮业务键核对是否已落库，再更新凭证。";
    }
    return "认证失败：检查 --token 是否过期，或在 wl-test.config.json 配置 auth 段（账号密码自动登录/自动重登）";
  }
  if (entry?.httpStatus >= 500 || /HTTP=5\d\d|网络错误|超时|ECONNREFUSED|无响应/.test(reason)) {
    return "检查服务日志、目标地址和网络状态，核实失败请求有无写入后再重跑";
  }
  switch (kind) {
    case "smoke":
      return "最基础的列表查询都不通：先人工打开页面/调一次接口确认服务状态，再检查契约的 externalPath 与 successCode 是否写对";
    case "create":
    case "update":
      return "写操作失败：核对断言、业务响应码与接口路径。若是业务校验拒绝，核对 payload 和字典字段；若是系统错误，转后端排查";
    case "readback":
      return "写后读回不一致（数据正确性问题）：对比断言中不一致的字段，确认是写入丢失还是查询投影缺字段——涉及事务/一致性，转后端定位";
    case "negative":
      return "负例未被拒绝 = 后端校验缺口：按失败步骤中的字段名，找后端补对应校验（必填/类型/长度/枚举），这是被测系统的缺陷而不是测试问题";
    case "duplicate":
      return "重复提交产生了脏数据：后端缺少业务键唯一约束或幂等控制，转后端加唯一索引/幂等键。请核对本轮清理结果";
    case "duplicate-concurrent":
      return "并发窗口重复落库：后端唯一约束缺失（顺序重复被拦截不代表并发安全），必须加数据库唯一索引而非仅应用层校验；本测试已登记清理";
    case "permission":
      return "无权限 token 仍能访问 = 越权风险：检查后端权限拦截配置（注解/网关规则）是否覆盖该接口，转后端修复";
    case "pagination":
      return "分页边界处理不当（current=0 / 超大 size）：后端应钳制或拒绝非法分页参数而非 5xx";
    case "detail":
    case "remove":
      return "主键操作失败：确认新增步骤是否返回真实业务主键，并核对 detail/remove 的主键路径";
    case "verify-gone":
      return "核对清理请求、主键和复查范围。未取得完整证据时保留待确认状态。";
    default:
      return null;
  }
}

async function runStep(step) {
  const entry = {
    id: step.id,
    name: step.name,
    kind: step.kind,
    status: "pass",
    assertions: [],
    durationMs: 0,
    ...(step.dimension ? { dimension: step.dimension } : {}),
  };
  const started = Date.now();
  try {
    const gate = step.gate?.();
    if (gate) {
      entry.status = "skip";
      entry.reason = `前置失败: ${gate}`;
      return entry;
    }
    await step.execute(entry);
  } catch (e) {
    entry.status = "error";
    entry.reason = e.message;
  }
  entry.durationMs = Date.now() - started;
  if (entry.snapshot) entry.snapshot = truncateStr(entry.snapshot, 600);
  // 失败诊断指引：让开发/测试拿到结果就知道下一步找谁、做什么（v0.16.0）
  if (entry.status === "fail" || entry.status === "error") {
    entry.hint = diagnose(step.kind, entry.reason ?? "", entry);
  }
  return entry;
}

const assert = (entry, name, pass, detail = "") => {
  entry.assertions.push({ name, pass: Boolean(pass), detail: String(detail) });
  if (!pass && entry.status === "pass") {
    entry.status = "fail";
    entry.reason = `断言失败: ${name}${detail ? ` — ${detail}` : ""}`;
  }
};


function buildApiSuite(options, plan, session, policy, timing) {
  const { noPermToken, permWriteProbe, readOnly, lenientCoercion } = options;
  const { summary, primaryKey, createFields, recordId, opByKey, pagination, maxSize, dict } = plan;
  const { http, queryWithRetry } = session;
  const { isSuccess, succeeded, assertNoSoftFailure, denied, refused, notFound,
    responseInfo, guardTransport, guardNegative } = policy;
  const runId = "AT_" + randomBytes(6).toString("hex").toUpperCase();

  const drift = { missing: [], extra: [], typeMismatch: [] };
  const initialIds = new Set();
  const cleanupIds = new Set();
  const pendingIds = new Map();
  const unreportedIds = new Set();
  let baselineComplete = false;
  let unresolvedWrites = 0;

  // 响应里的主键只是候选。必须用新增前的清单和本轮业务值确认归属后，才允许更新/清理。
  function trackCreate(response, payload) {
    if (!isSuccess(response)) {
      if (response.status === 0 || response.status >= 500 || authExpired(response) || (response.ok && (!response.json || /^5\d{2,3}$/.test(response.json.code)))) unresolvedWrites++;
      return null;
    }
    const id = recordId(response.json?.data);
    if (!id || initialIds.has(id)) {
      unresolvedWrites++;
      return null;
    }
    if (!pendingIds.has(id) && !cleanupIds.has(id)) pendingIds.set(id, payload);
    return id;
  }

  // ── 共享状态 ───────────────────────────────
  const ctx = {
    createdId: null,
    createdRecord: null,
    payload: null,
    pageFailed: false,
    createFailed: false,
    owned: false,
  };

  function allowedValues(field) {
    const mapped = dict?.__fieldMap__?.[field.name];
    const values = (mapped && dict?.[mapped]) || dict?.[field.name] || (typeof field.enum === "string" && dict?.[field.enum]);
    return Array.isArray(values) && values.length ? values : enumOptions(field);
  }

  // 构造合法 payload（数据工厂 + 字典注入；runIdOverride 用于负例独立业务键，
  // 避免与正例 create 的重复校验相互掩盖）
  const buildPayload = (mutate = {}, runIdOverride, updating = false) => {
    const effRunId = runIdOverride || runId;
    const payload = {};
    for (const f of createFields) {
      if (f.required || f.requiredOnCreate) {
        payload[f.name] = buildDummyValue(f, { runId: effRunId, updating });
      }
    }
    if (Object.keys(payload).length === 0) {
      for (const f of createFields.slice(0, 3)) payload[f.name] = buildDummyValue(f, { runId: effRunId, updating });
    }
    for (const field of createFields) {
      if (!Object.hasOwn(payload, field.name)) continue;
      const values = allowedValues(field);
      if (values.length) payload[field.name] = values[0];
    }
    return { ...payload, ...mutate };
  };

  const replaceId = (path, id) => path.replace(/\{id\}/g, encodeURIComponent(id));
  const pageSize = Math.min(100, maxSize);
  const pageParams = (current, size) => ({
    [pagination.requestCurrent || "current"]: current,
    [pagination.requestSize || "size"]: size,
  });
  async function queryRecords(extra = {}, current = 1, size = pageSize, useToken) {
    const op = opByKey.page;
    const method = op.method || "POST";
    const params = { ...pageParams(current, size), ...extra };
    const url = method === "GET"
      ? op.externalPath + (op.externalPath.includes("?") ? "&" : "?") + new URLSearchParams(params)
      : op.externalPath;
    const r = await queryWithRetry(url, { method, body: method === "GET" ? undefined : params, useToken });
    const page = readPage(r, pagination);
    page.valid &&= succeeded(r);
    return page;
  }

  const matchesId = (rec, target) => recordId(rec) === target;
  const findRecordById = (records, id) => records.find(rec => matchesId(rec, id)) || null;
  function detailRequest(id) {
    const { externalPath, method } = opByKey.detail;
    const request = method === "GET" ? queryWithRetry : http;
    return request(replaceId(externalPath, id), { method });
  }
  const hasDetail = opByKey.detail?.externalPath?.includes("{id}");
  const same = (actual, want) => actual != null && typeof actual !== "object" &&
    (typeof want === "number" ? decimalPlaces(actual) !== null && Number(actual) === want : String(actual).trim() === String(want).trim());
  const runMarked = (row, payload) => Object.entries(payload).some(([key, value]) =>
    (String(value).includes(runId) || String(value).startsWith("AT_" + runId.slice(-6))) && same(row[key], value));

  // 仅搜索目标主键。第一页不足时优先按主键读取，否则有界翻页，不把重复页当作覆盖证明。
  async function locateRecords(ids, verifyAbsent = false) {
    const found = new Map(), seen = new Set();
    const first = await queryRecords();
    let page = first;
    for (let current = 1; current <= 20; current++) {
      if (!page.valid || page.total !== first.total || (!page.records.length && page.total > 0)) break;
      for (const row of page.records) {
        const id = recordId(row);
        if (!id || seen.has(id)) return { found, complete: false };
        seen.add(id);
        // 返回同一主键或拒绝重复请求时，服务仍可能额外写入一行。标记只能提供线索，不能授权删除。
        if (timing.cleanupDeadline !== Infinity && ctx.payload && !initialIds.has(id) && !cleanupIds.has(id) &&
          !pendingIds.has(id) && id !== ctx.createdId && runMarked(row, ctx.payload)) unreportedIds.add(id);
        if (ids.has(id)) found.set(id, row);
      }
      if (seen.size > page.total) break;
      // 列表可能先过滤软删除，详情仍然可读。已验证可用的详情也必须确认不存在，才允许重复删除。
      const verifyDetail = verifyAbsent && hasDetail && ctx.detailVerified;
      if ((seen.size === page.total && !verifyDetail) || found.size === ids.size) return { found, complete: true };
      if (hasDetail && (!verifyAbsent || ctx.detailVerified)) {
        const detailIds = new Set();
        for (const id of ids) {
          if (found.has(id)) continue;
          const r = await detailRequest(id);
          if (succeeded(r) && objectRecord(r.json?.data) && matchesId(r.json.data, id)) {
            found.set(id, r.json.data);
            detailIds.add(id);
          } else if (!verifyAbsent || !missingDetail(r)) return { found, complete: false };
        }
        return { found, complete: true, detailIds };
      }
      if (current === 20 || Date.now() >= (timing.cleanupDeadline === Infinity ? timing.deadline : timing.cleanupDeadline)) break;
      page = await queryRecords({}, current + 1);
    }
    return { found, complete: false };
  }

  function confirmOwnership(id, row) {
    if (!row || !pendingIds.has(id) || initialIds.has(id)) return false;
    const payload = pendingIds.get(id);
    const fields = Object.entries(payload).filter(([key]) => Object.hasOwn(row, key));
    const matching = fields.length > 0 && fields.every(([key, value]) => same(row[key], value));
    // 并发返回的每个主键都需要自己的读回证据。空库也可能同时出现其他会话的写入。
    if (!matching || (!baselineComplete && !runMarked(row, payload))) return false;
    pendingIds.delete(id);
    cleanupIds.add(id);
    return true;
  }

  // 漂移检测（首个成功列表响应的记录 vs 契约声明）
  const collectDrift = (record, operation = "page") => {
    if (!record || typeof record !== "object") return;
    const declared = declaredRecordFields(summary, operation);
    if (declared.length === 0) return;
    const declaredNames = new Set(declared.map((f) => f.name).filter(Boolean));
    for (const key of Object.keys(record)) {
      if (!declaredNames.has(key) && !AUDIT_FIELDS.test(key)) {
        if (!drift.extra.some((d) => d.field === key)) {
          drift.extra.push({ field: key, detail: "响应有但契约未声明" });
        }
      }
    }
    for (const f of declared) {
      if (!f.name) continue;
      if (!(f.name in record)) {
        if (!drift.missing.some((d) => d.field === f.name)) {
          drift.missing.push({ field: f.name, detail: "契约声明但响应缺失" });
        }
        continue;
      }
      const want = declaredJsType(f);
      const got = actualJsType(record[f.name]);
      if (want && got && want !== got) {
        drift.typeMismatch.push({ field: f.name, declared: want, actual: got });
      }
    }
  };

  // 只约束该操作声明的响应模型。数据库列、写入模型与返回值允许使用不同单位和精度。
  function checkNumericResponse(entry, operation, rows) {
    const fields = summary.operationModels?.[operation]?.responseFields;
    if (!fields?.length || !rows.length) return;
    const recordsField = (pagination.responseRecords || pagination.recordsPath || "records").split(".").at(-1);
    if (operation === "page" && fields.some(f => f.type === "array" && f.name === recordsField)) return;
    for (const f of fields) {
      if (!isNumericField(f) || !f.name || /[.\[\]]/.test(f.name)) continue;
      const digits = f.constraints?.fractionDigits ?? f.fractionDigits;
      const hasScale = Number.isSafeInteger(digits) && digits >= 0;
      if (!hasScale && f.nullable === undefined && !f.required) continue;
      const index = rows.findIndex(row => {
        if (!Object.hasOwn(row, f.name)) return f.required === true;
        const value = row[f.name];
        if (value === null) return f.nullable === false;
        const places = decimalPlaces(value);
        return places === null || (hasScale && places > digits);
      });
      assert(entry, `${operation} 数值回读符合契约: ${f.name}`, index < 0,
        index < 0 ? "" : `第 ${index + 1} 行，核对字段缺失、空值与数值类型${hasScale ? "，小数最多 " + digits + " 位" : ""}`);
    }
  }

  // ══ DAG 步骤定义 ═════════════════════════════
  // parallel=true 的连续步骤在执行期并发执行（有界并发），报告仍按定义顺序输出。
  // dimension 与细粒度用例（case-fine-gen）的 dimension 字符串一致——summary.dimensionCoverage
  // 提供"声明 ↔ 实际执行"的追溯闭环。
  const steps = [];
  let seq = 0;
  const S = (kind, name, gate, execute, { parallel = false, dimension = null } = {}) =>
    steps.push({ id: `S${String(++seq).padStart(2, "0")}`, kind, name, gate, execute, parallel, dimension });

  const detailTarget = () => readOnly ? ctx.lookupId : ctx.owned && ctx.createdId;
  const missingDetail = r => (notFound(r) && !denied(r) && !objectRecord(r.json?.data)) ||
    (succeeded(r) && (r.json?.data === null || (Array.isArray(r.json?.data) && r.json.data.length === 0)));

  registerCrud();
  registerMissingKeyProbes();
  if (opByKey.create) registerFieldProbes({ S, ctx, runId, createFields, lenientCoercion, allowedValues, buildPayload,
    trackCreate, create: opByKey.create, http, policy });
  registerBehaviorProbes();
  const deletedIds = registerCleanup();
  return { steps, drift, runId, ctx, cleanupIds, pendingIds, unreportedIds, deletedIds,
    get unresolvedWrites() { return unresolvedWrites; } };

  function registerCrud() {
    // S01 列表冒烟 + 结构断言 + 漂移基准
    if (opByKey.page) {
      S("smoke", "列表查询冒烟（结构断言）", null, async (entry) => {
        const { r, records, total, valid } = await queryRecords();
        entry.httpStatus = r.status;
        entry.responseCode = r.json?.code;
        entry.snapshot = JSON.stringify(r.snapshot);
        ctx.pageFailed = !valid || (!records?.length && total > 0);
        if (!guardTransport(entry, r)) return;
        assert(entry, "成功信封", isSuccess(r), responseInfo(r));
        if (!isSuccess(r)) return;
        assertNoSoftFailure(entry, r, "列表");
        assert(entry, "records 为记录数组", Array.isArray(records) && records.every(objectRecord), "列表记录缺失或类型错误");
        assert(entry, "total 为非负整数且不少于当前记录数", Number.isSafeInteger(total) && total >= (records?.length ?? 0), String(total));
        assert(entry, "首屏记录与总数一致", total === 0 || records?.length > 0, "总数大于零却没有首屏记录");
        if (!valid) return;
        checkNumericResponse(entry, "page", records);
        if (entry.status === "fail") ctx.pageFailed = true;
        if (records.length) collectDrift(records[0]);
        for (const row of records) {
          const key = recordId(row);
          if (key) initialIds.add(key);
        }
        baselineComplete = total === initialIds.size;
        if (readOnly && !ctx.pageFailed) ctx.lookupId = initialIds.values().next().value;
      });
    }

    // S02 新增（正例）
    if (opByKey.create) {
      S("create", "新增（合法 payload）", null, async (entry) => {
        if (ctx.pageFailed) {
          ctx.createFailed = true;
          entry.status = "error";
          entry.reason = "列表基线不可用，无法核实新增记录归属，本轮未发送新增请求";
          return;
        }
        ctx.payload = buildPayload();
        const r = await http(opByKey.create.externalPath, { method: opByKey.create.method || "POST", body: ctx.payload });
        const returnedId = recordId(r.json?.data);
        const id = trackCreate(r, ctx.payload);
        entry.httpStatus = r.status;
        entry.responseCode = r.json?.code;
        entry.snapshot = JSON.stringify(r.snapshot);
        if (!guardTransport(entry, r)) {
          ctx.createFailed = true;
          return;
        }
        assert(entry, "成功信封", isSuccess(r), `HTTP=${r.status} code=${r.json?.code} msg=${r.json?.message ?? ""}`);
        if (isSuccess(r)) {
          if (!assertNoSoftFailure(entry, r, "新增")) ctx.createFailed = true;
          assert(entry, "主键不属于存量记录", !initialIds.has(returnedId), "返回存量主键，不能确认归属，禁止更新或删除");
          assert(entry, "返回真实业务主键", Boolean(id), "新增未返回主键，后续读回/清理无法执行");
          ctx.createdId = id;
          if (!id) ctx.createFailed = true;
        } else {
          ctx.createFailed = true;
        }
      });
    }

    // S03 写后读回（数据正确性）
    if (opByKey.page && opByKey.create) {
      S("readback", "写后读回字段比对", () => (ctx.pageFailed ? "列表查询失败" : ctx.createFailed || !ctx.createdId ? "新增失败" : null), async (entry) => {
        const { found, complete, detailIds } = await locateRecords(new Set([ctx.createdId]));
        const rec = found.get(ctx.createdId);
        ctx.owned = complete && confirmOwnership(ctx.createdId, rec);
        if (!ctx.owned && opByKey.remove) ctx.createFailed = true;
        assert(entry, "列表可查到新增主键", Boolean(rec), `queryPage 未查到 ${ctx.createdId}，疑似未真实落库`);
        if (rec) {
          ctx.createdRecord = rec;
          const source = detailIds?.has(ctx.createdId) ? "detail" : "page";
          collectDrift(rec, source);
          checkNumericResponse(entry, source, [rec]);
          let compared = 0;
          for (const [k, v] of Object.entries(ctx.payload)) {
            if (!Object.hasOwn(rec, k)) continue;
            assert(entry, `字段回读一致: ${k}`, same(rec[k], v), `写入 ${JSON.stringify(v)} → 读回 ${JSON.stringify(rec[k])}`);
            compared++;
          }
          assert(entry, "至少比对一个字段", compared > 0, "payload 字段均未出现在记录中");
          assert(entry, "已证实本轮新增记录归属", ctx.owned, "基线不完整、主键重复或业务值不一致");
        }
      });
    }

    // S04 更新（差异化字段值 + 读回验证）
    if (opByKey.update) {
      S("update", "更新（含主键）", () => (!ctx.owned ? "未证实本轮主键归属" : null), async (entry) => {
        // 用不同 runId 构造差异化 payload（业务键字段保持原值——真实系统业务键更新时不可变，
        // 字典/枚举字段保持合法值），读回验证非业务键字段确实生效——
        // 此前回放 create payload，"改没改成一样"测不出（更新链路假覆盖）
        const updated = buildPayload(undefined, `${runId}_UPD`, true);
        const updateFields = summary.fields?.updateRequest;
        const isBusinessKey = (k) => /(^|_)(id|no|code|key)$/.test(k.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase());
        for (const k of Object.keys(updated)) {
          if (updateFields && !updateFields.some(f => f.name === k && f.writable !== false && !f.readOnly && f.updatable !== false)) {
            delete updated[k];
            continue;
          }
          const field = createFields.find(f => f.name === k);
          if (isBusinessKey(k) || field?.readOnly || field?.updatable === false || AUDIT_FIELDS.test(k)) updated[k] = ctx.payload[k];
        }
        ctx.updatedDiffFields = Object.keys(updated).filter((k) => String(updated[k]) !== String(ctx.payload?.[k] ?? ""));
        if (!ctx.updatedDiffFields.length) {
          entry.status = "skip";
          entry.reason = "契约没有可安全变更的差异字段，未发送更新，未验证更新生效";
          return;
        }
        // BD 分页通常没有 revision。先读取本次主键的详情，核实归属后再提交乐观锁版本。
        if (summary.updateRevision) {
          const reply = hasDetail ? await detailRequest(ctx.createdId) : null;
          const rec = reply ? reply.json?.data : ctx.createdRecord;
          const matches = objectRecord(rec) && matchesId(rec, ctx.createdId)
            && (!reply || succeeded(reply)) && Object.entries(ctx.payload).some(([k, v]) => same(rec[k], v))
            && Object.entries(ctx.payload).every(([k, v]) => !Object.hasOwn(rec, k) || same(rec[k], v));
          assert(entry, "更新前核实本轮主键与业务值", matches, "详情缺失、主键不符或数据已被替换，未更新");
          if (!matches) return;
          assert(entry, "读取乐观锁版本", Number.isSafeInteger(rec.revision), "缺少有效 revision，未更新");
          if (entry.status !== "pass") return;
          updated.revision = rec.revision;
        }
        ctx.updatedPayload = { ...updated, [primaryKey || "id"]: ctx.createdId };
        const r = await http(replaceId(opByKey.update.externalPath, ctx.createdId), {
          method: opByKey.update.method || "PUT",
          body: ctx.updatedPayload,
        });
        entry.httpStatus = r.status;
        entry.responseCode = r.json?.code;
        entry.snapshot = JSON.stringify(r.snapshot);
        assert(entry, "成功信封", isSuccess(r), r.error || `HTTP=${r.status} code=${r.json?.code}`);
        assertNoSoftFailure(entry, r, "更新");
        ctx.updateFailed = !succeeded(r);
        if (!ctx.updateFailed && !opByKey.detail) {
          const { found, complete } = await locateRecords(new Set([ctx.createdId]));
          const row = complete ? found.get(ctx.createdId) : null;
          if (row) checkNumericResponse(entry, "page", [row]);
          assertUpdate(entry, row);
        }
      }, { dimension: "op-update" });
    }

    function assertUpdate(entry, rec) {
      if (summary.updateRevision?.increment) {
        assert(entry, "更新后 revision 递增", rec?.revision === ctx.updatedPayload.revision + 1,
          "检查后端乐观锁更新与详情版本回读");
      }
      for (const field of ctx.updatedDiffFields) {
        assert(entry, "更新生效回读一致: " + field, same(rec?.[field], ctx.updatedPayload[field]),
          "更新字段未返回或值不一致，请核查更新是否落库");
      }
      ctx.updateConfirmed = entry.status === "pass";
    }

    // 详情必须确实是本次主键，不能把成功码、空对象或另一条相似记录当作更新证据。
    if (opByKey.detail) {
      S("detail", readOnly ? "只读详情（按列表主键核对）" : "详情（真实主键 + 更新生效校验）",
        () => detailTarget() ? null : readOnly ? "没有可读取的列表主键，未核验已有记录详情" : "未证实本轮主键归属", async (entry) => {
        const r = await detailRequest(detailTarget());
        entry.httpStatus = r.status;
        entry.responseCode = r.json?.code;
        entry.snapshot = JSON.stringify(r.snapshot);
        if (!guardTransport(entry, r)) return;
        assert(entry, "成功信封", isSuccess(r), responseInfo(r));
        if (!succeeded(r)) { assertNoSoftFailure(entry, r, "详情"); return; }
        const rec = r.json?.data;
        ctx.detailVerified = objectRecord(rec) && matchesId(rec, detailTarget());
        assert(entry, "详情存在且主键与本轮一致", ctx.detailVerified, "详情为空或主键不符");
        if (!ctx.detailVerified) return;
        collectDrift(rec, "detail");
        checkNumericResponse(entry, "detail", [rec]);
        if (ctx.updatedPayload && !ctx.updateFailed) assertUpdate(entry, rec);
      });
    }
  }

  function registerMissingKeyProbes() {
    // S05b 不存在主键探针（op-notfound）：确定性不存在的主键，断言"业务拒绝或空数据 + 非 5xx"
    // ——细粒度用例早已声明（此前 autoExec:false 人工执行，实则执行器数据齐备）
    const notFoundKey = `NOT_EXIST_${runId}`;
    const canProbeWrite = () => {
      const absent = ctx.probeMissing ?? (!opByKey.detail && baselineComplete);
      if (!ctx.owned || ctx.pageFailed || ctx.createFailed || initialIds.has(notFoundKey) || !absent) {
        return "缺少本轮新增记录或目标主键不存在的证据，未发送写探针";
      }
      return null;
    };
    if (opByKey.detail && !readOnly) {
      S("notfound", `不存在主键（detail ${notFoundKey}）`, null, async (entry) => {
        const r = await detailRequest(notFoundKey);
        entry.httpStatus = r.status;
        entry.responseCode = r.json?.code;
        entry.snapshot = JSON.stringify(r.snapshot);
        if (!guardTransport(entry, r)) return;
        ctx.probeMissing = missingDetail(r);
        assert(
          entry,
          "不存在主键返回业务拒绝/空数据且非 5xx",
          ctx.probeMissing || refused(r),
          `HTTP=${r.status} code=${r.json?.code}（对确定性不存在的主键返回了数据或 5xx）`,
        );
      }, { dimension: "op-notfound" });
    }
    if (opByKey.update) {
      S("notfound", `不存在主键（update ${notFoundKey}）`, () => canProbeWrite() ||
        (summary.updateRevision && !ctx.updatedPayload ? "未取得更新版本" : null), async (entry) => {
        const body = { ...(ctx.updatedPayload ?? ctx.payload ?? {}), [primaryKey || "id"]: notFoundKey };
        const r = await http(replaceId(opByKey.update.externalPath, notFoundKey), { method: opByKey.update.method || "PUT", body });
        entry.httpStatus = r.status;
        entry.responseCode = r.json?.code;
        entry.snapshot = JSON.stringify(r.snapshot);
        // 更新若被当成 upsert 或传输结果不明，不再按同一主键追加删除，交由使用者核实归属。
        if (isSuccess(r) || r.status === 0 || r.status >= 500 || authExpired(r)) {
          ctx.probeMissing = false;
          unresolvedWrites++;
        }
        if (!guardTransport(entry, r)) return;
        assert(entry, "更新不存在主键被拒绝且非 5xx", notFound(r) || refused(r), `HTTP=${r.status} code=${r.json?.code}（更新不存在主键仍返回成功——可能误写脏数据）`);
      }, { dimension: "op-notfound" });
    }
    if (opByKey.remove) {
      S("notfound", `不存在主键（remove ${notFoundKey}）`, canProbeWrite, async (entry) => {
        const r = await http(replaceId(opByKey.remove.externalPath, notFoundKey), { method: opByKey.remove.method || "DELETE" });
        entry.httpStatus = r.status;
        entry.responseCode = r.json?.code;
        entry.snapshot = JSON.stringify(r.snapshot);
        if (!guardTransport(entry, r)) return;
        assert(entry, "删除不存在主键拒绝或幂等且非 5xx", succeeded(r) || notFound(r) || refused(r), `HTTP=${r.status}（对不存在主键的删除返回 5xx）`);
      }, { dimension: "op-notfound" });
    }
  }

  function registerBehaviorProbes() {
    // S09 重复提交（幂等性，顺序）
    if (opByKey.create) {
      S("duplicate", "重复提交（拒绝或幂等）", () => (ctx.createFailed ? "新增正例失败" : null), async (entry) => {
        const r = await http(opByKey.create.externalPath, { method: opByKey.create.method || "POST", body: ctx.payload });
        const dupId = trackCreate(r, ctx.payload);
        entry.httpStatus = r.status;
        entry.responseCode = r.json?.code;
        entry.snapshot = JSON.stringify(r.snapshot);
        if (!guardNegative(entry, r)) return;
        if (refused(r)) {
          assert(entry, "重复提交被拒绝", true);
        } else {
          if (succeeded(r) && dupId && dupId === ctx.createdId) {
            assert(entry, "幂等返回同一主键", true);
          } else {
            assert(entry, "重复提交未产生脏数据", false, `重复 create 返回新主键 ${dupId}（业务键重复未拦截，数据污染风险）`);
          }
        }
      }, { parallel: true, dimension: "op-duplicate" });
    }

    // S09b 重复提交-并发（唯一约束/race 探针）：同业务键 5 并发，
    // 顺序 duplicate 测不出并发窗口的重复落库——本步骤直接暴露唯一约束缺失
    if (opByKey.create) {
      S("duplicate-concurrent", "重复提交-并发（同业务键 ×5）", () => (ctx.createFailed ? "新增正例失败" : null), async (entry) => {
        const rs = await Promise.all(
          Array.from({ length: 5 }, () => http(opByKey.create.externalPath, { method: opByKey.create.method || "POST", body: ctx.payload })),
        );
        const ids = rs.map(r => trackCreate(r, ctx.payload));
        const transportFail = rs.find((r) => r.status === 0);
        if (transportFail) {
          entry.status = "error";
          entry.reason = `网络错误: ${transportFail.error || "无响应"}`;
          return;
        }
        const distinct = [...new Set(ids.filter(id => id && id !== ctx.createdId))];
        const invalid = rs.find((r, index) => !refused(r) && (!succeeded(r) || !ids[index]));
        if (invalid) {
          entry.httpStatus = invalid.status;
          entry.responseCode = invalid.json?.code;
          assert(entry, "每次并发响应均为预期拒绝或成功返回主键", false, responseInfo(invalid));
          return;
        }
        assert(
          entry,
          "并发同键至多一条新记录或幂等同键",
          distinct.length === 0,
          `并发提交同业务键产生 ${distinct.length} 个重复主键（${distinct.slice(0, 3).join(", ")}）— 唯一约束/幂等缺失，race 窗口数据污染风险`,
        );
      }, { parallel: true, dimension: "op-duplicate-concurrent" });
    }

    // S10-S13 权限（读默认 / 写探针可选）
    // 注意：步骤在执行前同步构建，依赖运行期状态的判断必须放在 gate 闭包里，
    // 否则 ctx.createdId 构建期恒为 null，探针永不注册（权限覆盖虚报）
    if (noPermToken) {
      const permProbe = (op, useId) =>
        S(
          "permission",
          `权限拒绝（${op.key}）`,
          () => (useId || op.key === "create") && !detailTarget() ? "没有可核验的主键" : null,
          async (entry) => {
            const path = useId ? replaceId(op.externalPath, detailTarget()) : op.externalPath;
            const r = op.key === "page" ? (await queryRecords({}, 1, pageSize, noPermToken)).r : await http(path, {
              method: op.method || "GET",
              body: (op.method || "GET") === "GET" || op.method === "DELETE" ? undefined : ctx.payload ?? { current: 1, size: 10 },
              useToken: noPermToken,
            });
            if (op.key === "create") trackCreate(r, ctx.payload);
            entry.httpStatus = r.status;
            entry.responseCode = r.json?.code;
            entry.snapshot = JSON.stringify(r.snapshot);
            if (!guardTransport(entry, r)) return;
            assert(
              entry,
              "无权限账号被拒绝",
              denied(r),
              `没有收到明确的权限拒绝（HTTP=${r.status} code=${r.json?.code}）— 权限未拦截`,
            );
          },
          { parallel: true, dimension: "op-permission" },
        );
      if (opByKey.page) permProbe(opByKey.page, false);
      if (opByKey.detail) permProbe(opByKey.detail, true);
      if (permWriteProbe) {
        if (opByKey.create) permProbe(opByKey.create, false);
        if (opByKey.remove) permProbe(opByKey.remove, true);
      }
    }

    // S14 分页边界（鲁棒性探针）
    if (opByKey.page) {
      S("pagination", "分页边界（size 超 max / current=0）", () => (ctx.pageFailed ? "列表查询失败" : null), async (entry) => {
        for (const [label, current, size] of [["size 超限", 1, maxSize + 100000], ["current=0", 0, 10]]) {
          const { r, valid } = await queryRecords({}, current, size);
          entry.snapshot = JSON.stringify(r.snapshot);
          entry.httpStatus = r.status;
          entry.responseCode = r.json?.code;
          if (!guardTransport(entry, r)) return;
          assert(entry, label + " 返回有效列表或明确的参数拒绝", valid || refused(r), responseInfo(r));
          if (entry.status !== "pass") return;
        }
      }, { dimension: "op-pagination" });
    }

    // S14b 组合查询收敛探针（op-query-combine）：显式声明 ≥2 个查询字段才执行（page-spec 的 query
    // 或 gen-contract 导入的 models.queryRequest），现有无声明契约自动跳过。
    // 用本次创建的记录验证查询条件真实生效：按字段A查 → 必命中；A+改值的字段B查 → 必不命中
    // （后者若命中 = 查询条件被后端忽略，列表过滤失真——典型的"查询没生效"缺陷）
    const qFields = queryFilters(summary).slice(0, 2);
    if (opByKey.page && opByKey.create && qFields.length === 2) {
      S("query-combine", `组合查询收敛（${qFields[0].name} + ${qFields[1].name}）`, () => {
        if (ctx.createFailed) return "新增失败，无锚定记录";
        if (!ctx.payload) return "无 create payload";
        const [qa0, qb0] = qFields;
        if (ctx.payload[qa0.name] === undefined || ctx.payload[qb0.name] === undefined) {
          return `create payload 未包含查询字段（${qa0.name}/${qb0.name}），无法锚定`;
        }
        return null;
      }, async (entry) => {
        const [qa, qb] = qFields;
        const current = ctx.updatedPayload && !ctx.updateFailed ? { ...ctx.payload, ...ctx.updatedPayload } : ctx.payload;
        const aValue = current[qa.name];
        const bValue = current[qb.name];
        // 1. 仅按 A 查 → 本次主键应命中
        const ra = await queryRecords({ [qa.name]: aValue });
        if (!guardTransport(entry, ra.r)) return;
        if (!ra.valid) {
          assert(entry, "单条件查询返回有效列表", false, responseInfo(ra.r));
          return;
        }
        const hitA = findRecordById(ra.records, ctx.createdId) !== null;
        assert(entry, `按 ${qa.name} 查询命中本次记录`, hitA, `查询值 ${JSON.stringify(aValue)} 未过滤出本次记录——条件可能未生效`);
        // 2. A + 与本次记录不同的 B 值 → 不应命中（B 条件必须收敛结果集）
        const rb = await queryRecords({ [qa.name]: aValue, [qb.name]: `${String(bValue)}_NO_MATCH_X` });
        if (!guardTransport(entry, rb.r)) return;
        if (!rb.valid || rb.total !== rb.records.length) {
          assert(entry, "组合查询返回可完整核对的记录集", false, responseInfo(rb.r));
          return;
        }
        const hitAB = findRecordById(rb.records, ctx.createdId) !== null;
        assert(
          entry,
          `${qb.name} 条件收敛结果集`,
          !hitAB,
          `B 值不匹配仍返回本次记录——${qb.name} 查询条件被后端忽略（列表过滤失真）`,
        );
      }, { dimension: "op-query-combine" });
    }
  }

  function registerCleanup() {
    const { softFailed } = policy;
    // S15 清理（零污染）
    const deletedIds = new Set();
    if (opByKey.remove) {
      S("remove", "清理（精确主键删除）", () => (!cleanupIds.size && !pendingIds.size ? "无待清理记录" : null), async (entry) => {
        // 包括超时收尾和负例意外成功的候选记录。没有归属证据的主键只报告，不执行删除。
        if (opByKey.page) {
          const candidates = new Set([...cleanupIds, ...pendingIds.keys()]);
          const { found, complete } = await locateRecords(candidates);
          // 读回与清理之间主键可能被重新分配。仅接受原值或者本轮明确写入的新值。
          if (cleanupIds.has(ctx.createdId)) {
            const current = found.get(ctx.createdId);
            const fields = Object.keys(ctx.payload).filter(k => ctx.createdRecord?.[k] != null);
            const unchanged = current && fields.every(k => {
              if (!ctx.updatedPayload || !ctx.updatedDiffFields.includes(k)) return same(current[k], ctx.payload[k]);
              // 更新已被真实回读确认后，重复提交不能让字段退回新增时的旧值。
              return same(current[k], ctx.updatedPayload[k]) || (!ctx.updateConfirmed && same(current[k], ctx.payload[k]));
            });
            if (!complete || !unchanged) {
              cleanupIds.delete(ctx.createdId);
              unresolvedWrites++;
              assert(entry, "删除前归属与业务值一致", false, "目标已变化或无法回读，未删除 " + ctx.createdId);
            }
          }
          if (complete) for (const [id, row] of found) confirmOwnership(id, row);
        }
        assert(entry, "未发现带本轮业务标记的未登记主键", unreportedIds.size === 0, "未删除 " + [...unreportedIds].slice(0, 3).join(", "));
        assert(entry, "所有清理目标已核验归属", pendingIds.size === 0, "未确认归属，已保留主键 " + [...pendingIds.keys()].join(", "));
        const failedIds = [];
        const softFails = [];
        for (const id of cleanupIds) {
          const r = await http(replaceId(opByKey.remove.externalPath, id), { method: opByKey.remove.method || "DELETE" });
          if (!isSuccess(r)) failedIds.push(id);
          else if (softFailed(r)) softFails.push(`${id}: ${r.json?.message}`);
          else deletedIds.add(id);
          entry.httpStatus = r.status;
          entry.snapshot = JSON.stringify(r.snapshot);
        }
        assert(entry, "全部登记记录删除成功", failedIds.length === 0, `失败主键: ${failedIds.join(", ") || "-"}`);
        assert(entry, "删除无异常提示（软失败检出）", softFails.length === 0, `code 报成功但提示异常: ${softFails.slice(0, 3).join("; ")}`);
      });
    }

    // 首次删除生效后才探测重复删除，防止第二次调用掩盖第一次删除无效。
    if (opByKey.remove && opByKey.page) {
      S("idempotent", "删除后重复删除（幂等）", () => (!ctx.createdId || !deletedIds.has(ctx.createdId) ? "本次没有已成功删除的新增主键" : null), async (entry) => {
        const beforeRepeat = await locateRecords(new Set([ctx.createdId]), true);
        if (!beforeRepeat.complete || beforeRepeat.found.size) {
          assert(entry, "首次删除未确认生效，已停止重复删除", false, "复查失败或主键仍存在");
          return;
        }
        const r = await http(replaceId(opByKey.remove.externalPath, ctx.createdId), { method: opByKey.remove.method || "DELETE" });
        entry.httpStatus = r.status;
        entry.responseCode = r.json?.code;
        entry.snapshot = JSON.stringify(r.snapshot);
        if (!guardTransport(entry, r)) return;
        const behavior = notFound(r) || refused(r) ? "拒绝" : succeeded(r) ? "幂等成功" : "异常响应";
        entry.detail = `重复删除行为: ${behavior}`;
        assert(entry, "重复删除非 5xx（拒绝或幂等）", succeeded(r) || notFound(r) || refused(r), `HTTP=${r.status}`);
      }, { dimension: "op-idempotent" });
    }

    // S16 清理复核（零污染验证）
    if (opByKey.page && opByKey.remove) {
      S("verify-gone", "清理后复查（零污染）", () => (cleanupIds.size === 0 ? "无登记记录" : null), async (entry) => {
        const { found, complete } = await locateRecords(cleanupIds, true);
        assert(entry, "清理后列表无残留", found.size === 0, "残留主键: " + [...found.keys()].join(", "));
        assert(entry, "复核清理结果", complete, "列表范围无法核实，或详情未确认不存在");
        assert(entry, "没有未登记的本轮写入线索", unreportedIds.size === 0, "请按业务标记核对 " + [...unreportedIds].slice(0, 3).join(", "));
        assert(entry, "所有删除均已收到成功回执", deletedIds.size === cleanupIds.size, "仍有删除请求未成功");
        assert(entry, "所有可能的新增都有可核对的主键", unresolvedWrites === 0 && !pendingIds.size,
          `${unresolvedWrites} 次写入缺少主键或未收到确定的响应`);
      });
    }

    return deletedIds;
  }
}

// All field probes use the same ownership ledger and negative response policy.
// A duplicate-key conflict, login error or transport failure is not validation.
function registerFieldProbes({ S, ctx, runId, createFields, lenientCoercion, allowedValues, buildPayload,
  trackCreate, create, http, policy }) {
  const { refused, succeeded, guardNegative } = policy;
  async function probe(entry, payload) {
    const response = await http(create.externalPath, { method: create.method || "POST", body: payload });
    trackCreate(response, payload);
    entry.httpStatus = response.status;
    entry.responseCode = response.json?.code;
    entry.snapshot = JSON.stringify(response.snapshot);
    return guardNegative(entry, response) ? response : null;
  }
  // Calls in the same parallel group can share Date.now(). Give every
  // negative its own key, leaving deliberate duplicate probes unchanged.
  let probeSequence = 0;
  const nextProbeKey = () => `${runId}_N${(++probeSequence).toString(36)}`;
  const requiresCreate = () => ctx.createFailed ? "新增正例失败，负例无判别力" : null;

  // S06-S08 负例：必填缺失 / 类型错误 / 超长越界
  // 每类覆盖全部符合条件字段（上限 8，防超大契约拖垮运行时）——
  // 与细粒度用例的 autoExec 声明一致（此前每类只采样第一个字段，声明与执行不符）
  const NEG_FIELD_CAP = 8;
  const requiredFields = createFields.filter((f) => f.required || f.requiredOnCreate).slice(0, NEG_FIELD_CAP);
  const numericFields = createFields.filter((f) => isNumericField(f)).slice(0, NEG_FIELD_CAP);
  const maxLengthFields = createFields.filter((f) => f.constraints?.maxLength || f.constraints?.length || f.maxLength).slice(0, NEG_FIELD_CAP);

  for (const requiredField of requiredFields) {
    S("negative", `负例：必填缺失（${requiredField.name}）`, requiresCreate, async (entry) => {
      const payload = buildPayload({ [requiredField.name]: undefined }, nextProbeKey());
      delete payload[requiredField.name];
      const r = await probe(entry, payload);
      if (!r) return;
      assert(entry, "后端拒绝缺失必填", refused(r), `缺失 ${requiredField.name} 仍返回成功（校验缺口）`);
    }, { parallel: true, dimension: "field-required" });
  }

  for (const numericField of numericFields) {
    S("negative", `负例：类型错误（${numericField.name} 传字符串）`, requiresCreate, async (entry) => {
      const payload = buildPayload({ [numericField.name]: "AT_NOT_A_NUMBER" }, nextProbeKey());
      const r = await probe(entry, payload);
      if (!r) return;
      if (refused(r)) {
        assert(entry, "后端拒绝非法类型", true);
      } else {
        if (lenientCoercion && succeeded(r)) {
          entry.status = "warn";
          entry.reason = `后端宽恕了 ${numericField.name} 的类型（隐式转换），记 warn（--lenient-coercion）`;
          assert(entry, "类型校验（宽松）", true, "后端隐式转换");
        } else {
          assert(entry, "后端拒绝非法类型", false, `传入字符串仍成功（用 --lenient-coercion 容忍隐式转换）`);
        }
      }
    }, { parallel: true, dimension: "field-type" });
  }

  for (const maxLengthField of maxLengthFields) {
    S("negative", `负例：超长越界（${maxLengthField.name}）`, requiresCreate, async (entry) => {
      const limit = maxLengthField.constraints?.maxLength || maxLengthField.constraints?.length || maxLengthField.maxLength;
      const payload = buildPayload({ [maxLengthField.name]: "X".repeat(Number(limit) + 10) }, nextProbeKey());
      const r = await probe(entry, payload);
      if (!r) return;
      assert(entry, "后端拒绝超长输入", refused(r), `超过 maxLength=${limit} 仍返回成功（校验缺口）`);
    }, { parallel: true, dimension: "field-length" });
  }

  // S08b 数值边界负例（field-numeric-boundary）：契约 constraints.min/max 驱动——
  // 越界值(min-1/max+1)必须被拒绝；边界值意外成功则登记清理。此前该维度留人工，实则数据齐备
  const boundedFields = createFields
    .filter((f) => {
      const min = f.constraints?.min ?? f.constraints?.minimum;
      const max = f.constraints?.max ?? f.constraints?.maximum;
      return isNumericField(f) && (min !== undefined || max !== undefined);
    })
    .slice(0, 4);
  for (const bField of boundedFields) {
    const min = bField.constraints?.min ?? bField.constraints?.minimum;
    const max = bField.constraints?.max ?? bField.constraints?.maximum;
    for (const [label, value] of [
      ...(min !== undefined ? [[`下界-1（${min - 1}）`, min - 1]] : []),
      ...(max !== undefined ? [[`上界+1（${max + 1}）`, max + 1]] : []),
    ]) {
      S("negative", `负例：数值越界（${bField.name} ${label}）`, requiresCreate, async (entry) => {
        const payload = buildPayload({ [bField.name]: value }, nextProbeKey());
        const r = await probe(entry, payload);
        if (!r) return;
        assert(entry, "后端拒绝数值越界", refused(r), `${bField.name}=${value}（越出 [${min ?? "-"}, ${max ?? "-"}]）仍成功——范围校验缺口`);
      }, { parallel: true, dimension: "field-numeric-boundary" });
    }
  }

  // S08c 既支持项目字典，也支持契约内联枚举。
  const enumFields = createFields.filter(f => allowedValues(f).length).slice(0, 4);
  for (const enumField of enumFields) {
    const invalid = outsideEnum(enumField, allowedValues(enumField));
    S("negative", `负例：非法枚举值（${enumField.name}）`, () => {
      if (ctx.createFailed) return "新增正例失败，负例无判别力";
      return invalid === undefined ? "无法单独构造符合类型和范围的枚举反例" : null;
    }, async (entry) => {
      const payload = buildPayload({ [enumField.name]: invalid }, nextProbeKey());
      const r = await probe(entry, payload);
      if (!r) return;
      assert(entry, "后端拒绝非法枚举值", refused(r), `${enumField.name} 传 ${invalid} 仍成功（枚举校验缺口）`);
    }, { parallel: true, dimension: "field-enum" });
  }
}

async function runSteps(steps, timing) {
  const results = [];
  const { requestTimeout, durationBudget } = timing;
  // ══ 执行 ═══════════════════════════════════
  // 主干（冒烟→新增→读回→更新→详情）严格顺序；连续 parallel 标记的步骤
  // （负例×N + 重复提交 + 权限探针，均用独立业务键/只读探针，互不依赖）
  // 以有界并发执行（默认全并发，组内天然有界：≤3+1+操作数），报告仍按定义顺序输出。
  // 到达总时限后跳过新探针，已登记的记录仍用有界的独立时间清理并复查。
  const deadline = Date.now() + durationBudget;
  timing.deadline = deadline;
  let durationExceeded = false;
  for (let i = 0; i < steps.length; ) {
    const cleanupStep = ["remove", "verify-gone"].includes(steps[i].kind);
    if (Date.now() > deadline) {
      durationExceeded = true;
    }
    if (durationExceeded && !cleanupStep) {
      const step = steps[i++];
      results.push({
        id: step.id,
        name: step.name,
        kind: step.kind,
        status: "skip",
        reason: `总时长超限（${Math.round(durationBudget / 1000)}s）——未执行步骤跳过，检查环境健康度或 --max-duration`,
        ...(step.dimension ? { dimension: step.dimension } : {}),
      });
      continue;
    }
    if (cleanupStep && timing.cleanupDeadline === Infinity) timing.cleanupDeadline = Math.max(deadline, Date.now()) + Math.min(60_000, requestTimeout * 2);
    if (!steps[i].parallel) {
      results.push(await runStep(steps[i]));
      i++;
      continue;
    }
    let j = i;
    while (j < steps.length && steps[j].parallel) j++;
    const group = steps.slice(i, j);
    const entries = await Promise.all(group.map((s) => runStep(s)));
    results.push(...entries);
    i = j;
  }
  durationExceeded ||= Date.now() > deadline;
  return { results, durationExceeded };
}

function cleanupSummary(results, suite) {
  const { cleanupIds, pendingIds, unreportedIds, deletedIds } = suite;
  const unresolvedWrites = suite.unresolvedWrites + pendingIds.size + unreportedIds.size;
  const cleanupVerified = results.some((r) => r.kind === "verify-gone" && r.status === "pass");
  const cleanupDone = unresolvedWrites === 0 && (cleanupIds.size === 0 || cleanupVerified);
  return {
    created: cleanupIds.size,
    cleaned: deletedIds.size,
    verified: cleanupVerified,
    pending: !cleanupDone,
    ...(unresolvedWrites ? { unresolvedWrites } : {}),
  };
}

function dimensionSummary(results, ctx, opByKey) {
  // 维度覆盖（声明 ↔ 执行追溯）：细粒度用例标注 autoExec 的 dimension 在此可对照实际执行数与通过数
  const dimensionCoverage = {};
  for (const r of results) {
    if (!r.dimension || r.status === "skip") continue;
    const c = (dimensionCoverage[r.dimension] ??= { executed: 0, passed: 0 });
    c.executed++;
    const updateReadbackFailed = r.dimension === "op-update" && ctx.updatedPayload && opByKey.detail &&
      !results.some(step => step.kind === "detail" && step.status === "pass");
    if (!updateReadbackFailed && (r.status === "pass" || r.status === "warn")) c.passed++;
  }
  return dimensionCoverage;
}

function apiDecisionLabel({ detailPending, decisionPass, readOnly, passRate }) {
  if (detailPending) return "列表未返回可用主键，详情待验证。请用包含可读记录的样本复查。";
  if (decisionPass) return readOnly ? "只读查询通过（未验证写入）" : "通过（可转测）";
  return passRate >= 80 ? "部分通过（需修复）" : "不通过（阻断转测）";
}

function summarizeApiRun(plan, suite, { results, durationExceeded }, auth, { noPermToken, readOnly }) {
  const { checkedFiles, opByKey, summary } = plan;
  const { ctx, drift, runId } = suite;
  // ── 汇总（兼容旧字段 + 新维度）─────────────
  const passed = results.filter((r) => r.status === "pass" || r.status === "warn").length;
  const failed = results.filter((r) => r.status === "fail").length;
  const errors = results.filter((r) => r.status === "error").length;
  const skipped = results.filter((r) => r.status === "skip").length;
  const warned = results.filter((r) => r.status === "warn").length;
  const executed = results.filter((r) => r.status !== "skip").length;
  const passRate = executed > 0 ? Math.round((passed / executed) * 100) : 0;

  const negatives = results.filter((r) => r.kind === "negative");
  const permissions = results.filter((r) => r.kind === "permission");
  const totalAssertions = results.reduce((n, r) => n + (r.assertions?.length || 0), 0);
  const failedAssertions = results.reduce((n, r) => n + (r.assertions?.filter((a) => !a.pass).length || 0), 0);

  const cleanup = cleanupSummary(results, suite);
  const detailPending = readOnly && !!opByKey.detail && !ctx.lookupId && !failed && !errors && !durationExceeded;
  const decisionPass = totalAssertions > 0 && failedAssertions === 0 && !durationExceeded && passRate >= SMOKE_PASS_RATE && failed === 0 && errors === 0 && !cleanup.pending && !detailPending;
  const decision = apiDecisionLabel({ detailPending, decisionPass, readOnly, passRate });

  return {
    checkedFiles: [...checkedFiles],
    summary: {
      entity: summary.entity || summary.pageName,
      ...(readOnly ? { readOnly: true } : {}),
      // 旧字段（quality-gate / report-generator 兼容）
      total: results.length,
      passed,
      failed,
      errors,
      skipped,
      passRate,
      // 布尔判定（CI 门禁消费，勿依赖中文文案判断）
      pass: decisionPass,
      decision,
      ...(detailPending ? { detailPending: true } : {}),
      cleanup,
      // 新维度
      warned,
      assertions: { total: totalAssertions, failed: failedAssertions },
      negatives: { total: negatives.length, passed: negatives.filter((r) => r.status === "pass").length, failed: negatives.filter((r) => r.status === "fail").length },
      permissions: { total: permissions.length, passed: permissions.filter((r) => r.status === "pass").length, failed: permissions.filter((r) => r.status === "fail").length, skipped: noPermToken ? 0 : 1 },
      drift,
      dimensionCoverage: dimensionSummary(results, ctx, opByKey),
      businessKey: runId,
      auth,
    },
    results,
  };
}

/**
 * 生成冒烟测试报告（Markdown，含负例/权限/漂移/清理复核章节）
 */
export function generateSmokeReport(execResult, title = "接口测试执行报告") {
  const s = execResult.summary;
  const lines = [
    `# ${title}`,
    ``,
    `## 执行概览`,
    ``,
    `| 指标 | 数值 |`,
    `|------|------|`,
    `| 实体 | ${s.entity} |`,
    `| 执行步骤 | ${s.total}（断言 ${s.assertions.total} 条，失败 ${s.assertions.failed} 条） |`,
    `| 通过 / 失败 / 错误 / 跳过 / 警告 | ${s.passed} / ${s.failed} / ${s.errors} / ${s.skipped} / ${s.warned ?? 0} |`,
    `| 通过率 | ${s.passRate}% |`,
    `| 业务键 | ${s.businessKey} |`,
    `| 结论 | ${s.decision} |`,
    ``,
  ];

  if (s.negatives && !execResult.readOnly) {
    lines.push(`## 负例执行`, ``, `| 类别 | 数量 | 通过 | 失败 |`, `|------|------|------|------|`);
    lines.push(`| 必填缺失/类型错误/超长 | ${s.negatives.total} | ${s.negatives.passed} | ${s.negatives.failed} |`, ``);
  }

  if (s.permissions && (!execResult.readOnly || s.permissions.total)) {
    lines.push(
      `## 权限验证`,
      ``,
      `| 数量 | 通过 | 失败 | 说明 |`,
      `|------|------|------|------|`,
      `| ${s.permissions.total} | ${s.permissions.passed} | ${s.permissions.failed} | ${s.permissions.skipped > 0 ? "未提供 --token-no-perm，已跳过" : "双账号验证"} |`,
      ``,
    );
  }

  if (s.drift && (s.drift.missing.length > 0 || s.drift.extra.length > 0 || s.drift.typeMismatch.length > 0)) {
    lines.push(`## 契约漂移检测`, ``, `| 类别 | 字段 | 说明 |`, `|------|------|------|`);
    for (const d of s.drift.missing) lines.push(`| 契约声明但缺失 | ${d.field} | ${d.detail} |`);
    for (const d of s.drift.extra) lines.push(`| 响应未声明 | ${d.field} | ${d.detail} |`);
    for (const d of s.drift.typeMismatch) lines.push(`| 类型不符 | ${d.field} | 契约 ${d.declared} / 实际 ${d.actual} |`);
    lines.push(``);
  }

  if (execResult.readOnly) {
    lines.push("## 只读范围", "", "仅核对查询响应，未执行写入、写权限探针或清理。", "");
  } else if (s.cleanup) {
    lines.push(
      `## 零污染清理`,
      ``,
      `- 登记 ${s.cleanup.created} 条写入，清理 ${s.cleanup.cleaned} 条，复查${s.cleanup.verified ? "✅ 无残留" : "⚠️ 未验证/有残留"}`,
      ``,
    );
  }

  lines.push(`## 步骤详情`, ``, `| 步骤 | 名称 | 类别 | HTTP | 结果 | 原因 | 诊断指引 |`, `|------|------|------|------|------|------|------|`);
  for (const r of execResult.results) {
    const icon = r.status === "pass" ? "✅" : r.status === "fail" ? "❌" : r.status === "error" ? "⚠️" : r.status === "warn" ? "🟡" : "⏭️";
    lines.push(`| ${r.id} | ${escapeMdCell(r.name)} | ${r.kind} | ${r.httpStatus ?? "-"} | ${icon} ${r.status} | ${escapeMdCell(r.reason ?? "")} | ${escapeMdCell(r.hint ?? "")} |`);
  }
  lines.push(``);

  return lines.join("\n");
}
