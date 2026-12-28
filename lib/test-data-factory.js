/**
 * test-data-factory.js — 测试数据工厂
 *
 * 按契约字段类型/约束/语义生成合法测试值，让 run-api 与 e2e 的写操作 payload 真实可过校验。
 * 规则优先级：enumValues > constraints > javaType/type > 字段名语义 > 兜底。
 */

import { typeCategory, isIntegerField, rawTypeName } from "./shared/types.js";

const NAME_RULES = [
  { pattern: /mail/i, value: "at_test@example.com" },
  { pattern: /phone|mobile/i, value: "13800138000" },
  { pattern: /id_?card|idcard/i, value: "110101199003070000" },
  { pattern: /(^|_)(url|website|homepage)$/i, value: "http://example.com" },
  { pattern: /(^|_)(status|state|flag)$/i, value: "1" },
  { pattern: /(^|_)(sort|seq|order_index)$/i, value: 1 },
  { pattern: /remark|comment|description|note/i, value: "AT_自动化测试备注", updated: "更新_AT_备注" },
  { pattern: /(^|_)version$/i, value: "v1" },
];

function truncate(value, maxLen) {
  if (!maxLen) return value;
  const limit = parseInt(maxLen, 10);
  if (!Number.isFinite(limit) || limit <= 0) return value;
  return String(value).slice(0, limit);
}

function applyConstraints(value, constraints) {
  if (!constraints) return value;
  let v = value;
  if (constraints.maxLength) v = truncate(v, constraints.maxLength);
  if (constraints.max_length) v = truncate(v, constraints.max_length);
  if (constraints.length) v = truncate(v, constraints.length);
  if (typeof v === "number") {
    if (constraints.minimum !== undefined && v < constraints.minimum) v = constraints.minimum;
    if (constraints.maximum !== undefined && v > constraints.maximum) v = constraints.maximum;
    if (constraints.min !== undefined && v < constraints.min) v = constraints.min;
    if (constraints.max !== undefined && v > constraints.max) v = constraints.max;
  }
  return v;
}

// BD 的源契约用 enumValues，协作契约用 enum 数组。字符串 enum 表示字典码。
export function enumOptions(field) {
  const values = [field.enumValues, field.enum].find(list => Array.isArray(list) && list.length);
  return (values || []).map(item => item && typeof item === "object" ? item.value ?? item.code : item)
    .filter(value => value !== undefined && value !== null);
}

// 枚举反例必须满足基础类型与长度/范围，避免把类型拒绝误判为枚举校验通过。
export function outsideEnum(field, values) {
  const known = new Set(values.map(String));
  const constraints = field.constraints || {};
  if (typeCategory(field) === "number" || typeof values[0] === "number") {
    const max = constraints.maximum ?? constraints.max ?? Number.MAX_SAFE_INTEGER;
    const start = Math.ceil(constraints.minimum ?? constraints.min ?? Math.min(0, max - known.size));
    for (let i = 0; i <= known.size && start + i <= max; i++) {
      if (!known.has(String(start + i))) return start + i;
    }
    return undefined;
  }
  if (typeCategory(field) === "boolean" || typeof values[0] === "boolean") {
    return [true, false].find(value => !known.has(String(value)));
  }
  return ["__WL_INVALID_ENUM__", "X", "Y", "Z", "0", "9"]
    .map(value => truncate(value, constraints.maxLength || constraints.length || field.maxLength))
    .find(value => !known.has(value) && value.length >= (constraints.minLength || 1));
}

/**
 * 生成单个字段的合法测试值
 * @param {object} field — { name, javaType|type, enumValues, constraints, comment }
 * @param {object} [ctx] — { runId } 业务键前缀（用于可识别、可清理）
 */
export function buildDummyValue(field, ctx = {}) {
  const runId = ctx.runId || "AT";
  // 1. 枚举优先
  const enums = enumOptions(field);
  if (enums.length) return enums[0];
  const name = String(field.name || "");
  const lower = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

  // 2. 类型驱动，避免按 flag、status 等名字把布尔/数字转成字符串。
  const category = typeCategory(field);
  if (category === "number") {
    const initial = applyConstraints(isIntegerField(field) || field.constraints?.fractionDigits === 0 ? 1 : 1.5, field.constraints);
    if (!ctx.updating) return initial;
    const next = applyConstraints(initial + 1, field.constraints);
    return next !== initial ? next : applyConstraints(initial - 1, field.constraints);
  }
  if (category === "boolean") {
    return !ctx.updating;
  }
  if (category === "date") {
    const t = String(field.format || rawTypeName(field)).toLowerCase().replace("date-time", "datetime");
    if (/localdate$/.test(t)) return "2026-01-01";
    if (/datetime|timestamp/.test(t)) return "2026-01-01 12:00:00";
    if (/time$/.test(t)) return "12:00:00";
    return "2026-01-01";
  }

  // 3. 字段名语义
  for (const rule of NAME_RULES) {
    if (rule.pattern.test(lower)) {
      const value = ctx.updating && rule.updated ? rule.updated : rule.value;
      return applyConstraints(category === "string" ? String(value) : value, field.constraints);
    }
  }

  // 4. 编号/编码类 → 唯一可识别值（含 runId，便于零污染识别与清理）
  if (/(^|_)(id|no|code|key)$/i.test(lower) && !/(^|_)org_?id$/i.test(lower)) {
    return applyConstraints(`${runId}_${Date.now() % 100000}`, field.constraints);
  }

  // 5. 兜底：中文测试数据（含 runId 前缀）
  return applyConstraints(`AT_${runId.slice(-6)}测试`, field.constraints);
}

/**
 * 按契约字段构造合法 create/update payload（必填字段必须有值，选填字段留空）
 * @param {Array} fields — 契约字段列表（bd fields 或 kit createRequest）
 * @param {object} [ctx] — { runId, includeOptional }
 */
export function buildCreatePayload(fields, ctx = {}) {
  const payload = {};
  for (const f of fields || []) {
    const required = f.requiredOnCreate || f.required;
    if (required || ctx.includeOptional) {
      payload[f.name] = buildDummyValue(f, ctx);
    }
  }
  return payload;
}
