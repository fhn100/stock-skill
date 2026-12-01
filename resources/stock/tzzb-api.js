/**
 * 同花顺投资决策（tzzb）接口共用层：登录态校验与 form-urlencoded POST。
 * 只被 sync-tzzb.js / tzzb-position.js 引用；本文件不含 cli( 注册，
 * opencli 扫描插件目录时不会把它当命令加载。
 */
import { AuthRequiredError, CommandExecutionError } from "@jackwener/opencli/errors";
import { REQUEST_MIN_INTERVAL_MS, sleep } from "./sync-common.js";

export const SITE = "tzzb.10jqka.com.cn";
export const PAGE_URL = `https://${SITE}/pc/index.html`;
export const API_BASE = `https://${SITE}/caishen_httpserver/tzzb`;
export const API_PATH = {
  ACCOUNT_LIST: "/caishen_fund/pc/account/v1/account_list",
  TRADE_HISTORY: "/caishen_fund/pc/account/v2/get_money_history",
  STOCK_POSITION: "/caishen_fund/pc/asset/v1/stock_position",
};

const FETCH_TIMEOUT_MS = 15000;

// 前置 Nginx 对单 IP 有限流，串行 + 最小间隔即可，不要并发拉取。
let lastRequestAt = 0;

/**
 * 判断 401/403 是否为登录态失效（重试无用，只有重新登录才能恢复）：
 * - 403 且 body 含 "Nginx forbidden" = 网关校验 v 字段失败
 * - 401 = sess_tk/cuc 过期
 */
function isLoginRejected(status, body) {
  return status === 401 || /nginx forbidden/i.test(body);
}

/**
 * 通用 POST：请求在浏览器上下文内发起，Cookie / UA / 网关签名都由浏览器登录态提供，
 * 本地不落任何凭证，也就不会遇到「Cookie 文件里的凭证被服务端轮换」的问题。
 * @returns {Promise<object>} ex_data
 */
export async function apiPost(page, path, params, userId) {
  const wait = lastRequestAt + REQUEST_MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();

  const body = new URLSearchParams({
    userid: userId,
    user_id: userId,
    TERMINAL: "1",
    VERSION: "0.0.0",
    ...params,
  }).toString();

  // 注意：不能用 page.fetchJson —— 它会把 body 做 JSON.stringify，
  // 而该接口要的是 form-urlencoded，会返回「服务器繁忙」。
  const payload = await page.evaluate(async (req) => {
    try {
      const res = await fetch(req.url, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
        body: req.body,
        signal: AbortSignal.timeout(req.timeoutMs),
      });
      return { status: res.status, text: await res.text() };
    } catch (e) {
      return { fetchError: String((e && e.message) || e) };
    }
  }, { url: `${API_BASE}${path}`, body, timeoutMs: FETCH_TIMEOUT_MS });

  if (!payload || typeof payload.status !== "number") {
    throw new CommandExecutionError(
      `浏览器请求失败: ${payload?.fetchError || "无响应"}`,
      `请确认浏览器可访问 ${PAGE_URL}`,
    );
  }

  const { status, text } = payload;
  if (status === 401 || status === 403) {
    if (isLoginRejected(status, text)) {
      throw new AuthRequiredError(SITE, `浏览器登录态已失效（HTTP ${status}）`, `请在浏览器重新登录 ${PAGE_URL} 后重试`);
    }
    throw new CommandExecutionError(`HTTP ${status}: 触发服务端风控限流`, "请稍后重试，或缩小同步区间");
  }
  if (status < 200 || status >= 300) {
    throw new CommandExecutionError(`HTTP ${status}: ${text.slice(0, 120)}`);
  }

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new CommandExecutionError(`响应不是合法 JSON: ${text.slice(0, 120)}`, `请确认浏览器已登录 ${PAGE_URL}`);
  }
  if (json.error_code !== "0") {
    throw new CommandExecutionError(`接口返回错误: ${json.error_msg || json.error_code || "未知错误"}`);
  }
  return json.ex_data || {};
}

/** 浏览器 Cookie 里有 userid == 已登录；顺带作为接口必填参数 */
export async function getSessionUserId(page) {
  const cookies = await page.getCookies({ url: PAGE_URL });
  const userId = String(cookies.find((c) => c.name === "userid")?.value || "");
  if (!/^\d+$/.test(userId)) {
    throw new AuthRequiredError(SITE, "浏览器未登录同花顺投资决策账号", `请在浏览器打开 ${PAGE_URL} 登录后重试`);
  }
  return userId;
}

/** 资金账户列表（只保留带 fund_key 的普通账户；两融在 rzrq 字段） */
export async function fetchAccounts(page, userId) {
  const data = await apiPost(page, API_PATH.ACCOUNT_LIST, {}, userId);
  return (data.common || []).filter((item) => item.fund_key);
}
