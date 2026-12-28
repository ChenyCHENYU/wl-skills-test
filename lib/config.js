/**
 * config.js — 项目级配置 + 环境档案 + .env（v0.16.0）
 *
 * 目标：把「每次敲一长串 --base-url --token --dict-file」变成一次配置、处处生效。
 *
 * 约定:
 *   项目根放 wl-test.config.json：
 *     {
 *       "profiles": {
 *         "default": { "baseUrl": "http://localhost:8080" },
 *         "sit":     { "baseUrl": "http://sit:8080", "token": "$SIT_TOKEN" },
 *         "uat":     { "baseUrl": "http://uat:8080", "token": "$UAT_TOKEN" }
 *       },
 *       "dictFile": "./dict.json",
 *       "auth": { "loginPath": "/login", "usernameEnv": "WL_USER", "passwordEnv": "WL_PASSWORD" }
 *     }
 *   也支持扁平写法（无 profiles，整体视为 default）。
 *   取值优先级: 命令行显式参数 > --profile 指定档案 > profiles.default > 扁平根键。
 *   字符串值支持 $VAR / ${VAR} 环境变量引用（含 .env 注入，token 不落盘明文）。
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** 解析 .env（KEY=VALUE，忽略 # 注释与空行）。只注入 process.env 中不存在的键。 */
export function loadEnvFile(cwd = process.cwd(), { inject = true } = {}) {
  const envPath = join(cwd, ".env");
  return existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf-8"), { inject }) : {};
}

export function parseEnv(content, { inject = false } = {}) {
  const loaded = {};
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    loaded[key] = value;
    if (inject && process.env[key] === undefined) process.env[key] = value;
  }
  return loaded;
}

function interpolate(value, env) {
  if (typeof value !== "string") return value;
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, b) => {
    const name = a || b;
    const resolved = Object.hasOwn(env, name) ? env[name] : undefined;
    if (resolved === undefined) {
      throw new Error(`配置引用的环境变量未定义: ${name}（请在 .env 或环境中提供）`);
    }
    return resolved;
  });
}

function deepInterpolate(value, env) {
  if (typeof value === "string") return interpolate(value, env);
  if (Array.isArray(value)) return value.map(item => deepInterpolate(item, env));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deepInterpolate(v, env)]));
  }
  return value;
}

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = value => typeof value === "string" && value.trim().length > 0;
const credentials = ["token", "noPermToken", "auth"];
function origin(value) {
  let url;
  try { url = new URL(value); } catch { /* No URL fragments in diagnostics. */ }
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("请检查 baseUrl 或 --base-url，使用不带凭据、查询参数和片段的 HTTP(S) 地址");
  }
  return url.origin;
}

// Shared options can cross environments. Credentials tied to an existing
// destination stay with that origin, even when the default token is unset.
function mergeProfile(base, next, env) {
  const merged = { ...base, ...next };
  if (base.baseUrl && next.baseUrl && credentials.some(key => base[key] != null && !Object.hasOwn(next, key))) {
    let same = false;
    try { same = origin(interpolate(base.baseUrl, env)) === origin(interpolate(next.baseUrl, env)); } catch { /* unavailable parent */ }
    if (!same) for (const key of credentials) if (!Object.hasOwn(next, key)) delete merged[key];
  }
  return merged;
}

/**
 * 加载项目配置（.env 只在本次解析生效，避免污染下一个项目）
 * @param {object} [opts] — { config: 显式配置路径, profile: 档案名, cwd }
 * @returns {{ config: object, profile: string, source: string|null, warning?: string }}
 */
export function loadWlConfig(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const profile = opts.profile ?? "default";
  const path = resolve(cwd, nonempty(opts.config) ? opts.config : "wl-test.config.json");
  const invalid = warning => ({ config: {}, profile, source: path, warning });
  if (opts.config !== undefined && !nonempty(opts.config)) return invalid("--config 需要配置文件路径");
  if (!nonempty(profile)) return invalid("--profile 需要指定档案名");
  if (!existsSync(path)) {
    if (opts.config !== undefined) return invalid("--config 指定的配置文件不存在，请核对路径");
    if (opts.profile !== undefined) return invalid("找不到 wl-test.config.json，无法选择 --profile 档案");
    return { config: {}, profile, source: null };
  }
  let raw, env;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8").replace(/^\uFEFF/, ""));
    env = { ...loadEnvFile(cwd, { inject: false }), ...process.env };
  } catch {
    return invalid("配置读取失败，请检查 JSON 格式和 .env 读取权限");
  }
  if (!isObject(raw)) return invalid("配置文件必须是 JSON 对象");
  const { profiles = {}, ...shared } = raw;
  if (!isObject(profiles) || (Object.hasOwn(profiles, "default") && !isObject(profiles.default))) return invalid("请检查 profiles 和默认档案格式");
  if (profile !== "default" && (!Object.hasOwn(profiles, profile) || !isObject(profiles[profile]))) {
    return invalid("--profile 对应的档案不存在或格式错误，请核对 profiles 中的名称");
  }
  try {
    const defaults = mergeProfile(shared, profiles.default ?? {}, env);
    const selected = profile === "default" ? defaults : mergeProfile(defaults, profiles[profile], env);
    // Explicit CLI tokens are literal. An unused configuration placeholder
    // must neither be evaluated nor block a valid CLI override.
    for (const [key, flag] of [["token", "token"], ["noPermToken", "token-no-perm"]]) {
      if (nonempty(opts.cli?.[flag])) delete selected[key];
    }
    const config = deepInterpolate(selected, env);
    if (raw.profiles && !config.baseUrl && !opts.cli?.["base-url"]) return invalid("当前档案缺少 baseUrl，请指定已配置的 --profile 或 --base-url");
    if (config.auth != null && !isObject(config.auth)) return invalid("请检查 auth 配置格式");
    for (const key of ["username", "password"]) {
      const name = config.auth?.[key + "Env"];
      if (name === undefined) continue;
      if (!nonempty(name) || !Object.hasOwn(env, name) || !nonempty(env[name])) {
        // setup historically wrote optional login placeholders beside tokens.
        if (nonempty(config.token) || nonempty(opts.cli?.token)) { delete config.auth; break; }
        return invalid("请在 .env 或环境中提供 auth." + key + "Env 指定的值");
      }
      config.auth[key] = env[name];
    }
    return { config, profile, source: path };
  } catch (e) {
    return { config: {}, profile, source: path, warning: e.message };
  }
}

/** CLI 键 ↔ 配置键映射（命令行显式值优先，配置补缺） */
export const CLI_CONFIG_MAP = {
  "base-url": "baseUrl",
  token: "token",
  "token-no-perm": "noPermToken",
  "dict-file": "dictFile",
  "reports-dir": "reportsDir",
  "api-prefix": "apiPrefix",
};

/**
 * 合并命令行与配置：返回补齐后的 opts（不改写显式 CLI 值）。
 * @param {object} opts — parseArgs 的 opts
 * @param {object} config — loadWlConfig().config
 */
export function withConfig(opts, config) {
  const merged = { ...opts };
  for (const [cliKey, cfgKey] of Object.entries(CLI_CONFIG_MAP)) {
    if ((merged[cliKey] === undefined || merged[cliKey] === true) && config[cfgKey] !== undefined) {
      merged[cliKey] = config[cfgKey];
    }
  }
  return merged;
}

/**
 * 命令入口便捷封装：读 --config/--profile（或项目根 wl-test.config.json），返回补齐后的 opts。
 * 无配置文件时零开销直通。
 */
export function resolveOpts(parsed) {
  const configPath = parsed.opts.config;
  const profile = parsed.opts.profile;
  const defaultPath = join(process.cwd(), "wl-test.config.json");
  const override = parsed.opts["base-url"];
  if (override !== undefined) origin(override);
  if (configPath === undefined && profile === undefined && !existsSync(defaultPath)) {
    return { opts: parsed.opts, config: {}, profile: null };
  }
  const wl = loadWlConfig({ config: configPath, profile, cli: parsed.opts });
  if (wl.warning) throw new Error(wl.warning);
  const base = wl.config.baseUrl;
  if (override !== undefined && base && origin(override) !== origin(base) && credentials.some(key => wl.config[key] != null)) {
    throw new Error("--base-url 已切换到其他服务，不能沿用原档案凭据，请选择对应的 --profile");
  }
  if (!override && (base !== undefined || profile !== undefined || configPath !== undefined || credentials.some(key => wl.config[key] != null))) origin(base);
  return { opts: withConfig(parsed.opts, wl.config), config: wl.config, profile: wl.profile };
}
