#!/usr/bin/env node

/**
 * 通过 TZZB MCP（caishen-mcp）把同花顺股票交易流水导入 DuckDB 暂存表。
 * 独立脚本，不依赖 opencli / 浏览器：纯 HTTP + OAuth。
 *
 * 用法: node sync-tzzb-mcp.js [options]
 *   --start <YYYYMMDD|YYYY-MM-DD>  开始日期（默认当月 1 号）
 *   --end   <YYYYMMDD|YYYY-MM-DD>  结束日期（默认当月最后一天；只给 start 时补到该月末）
 *   --account <账户名>             按账户名过滤（模糊匹配）；默认全部，传 all/* /全部 亦为全部
 *   --dry-run                      只拉取与解析，不写库
 *   --db <path>                    覆盖数据库路径（= STOCK_DB_OVERRIDE，隔离测试用）
 *   -h, --help                     显示帮助
 *
 * 数据落点：t_trade_record_mcp（独立暂存表），不触碰 t_trade_record / 匹配表 / 收益链路。
 *
 * ⚠️ 口径声明：MCP queryMoneyHistory 是有损投影——只有 opName（无 op 码）、只有 entryDate
 *   （日粒度，无 entry_time）、无 market_code/oid，无法复现 t_trade_record 的 history_id。
 *   本表原样保留 MCP 字段（含 raw_json），仅供查询/对账，不参与买卖配对与网格收益。
 *   要进收益链路仍用浏览器 REST 同步：opencli stock sync-tzzb。
 *
 * 授权：复用 Claude Code 已登记的 TZZB MCP OAuth（~/.claude/.credentials.json）。
 *   access token 约 5 分钟过期、refresh token 会旋转；本脚本到期自动刷新并把新 token
 *   原子回写同一凭据文件（带备份），使 Claude Code 与本脚本共用同一份有效授权。
 *   若 refresh 失效，请在 Claude Code 里 /mcp 重新认证 TZZB 后重试。
 *   可用环境变量 TZZB_MCP_CRED_FILE 指向其它凭据文件。
 */

import fs from "fs";
import { join } from "path";
import { homedir } from "os";
import { createHash } from "crypto";
import { withDb, extractDbFlag } from "./db.js";
import { TABLE } from "./constants.js";
import { ensureMcpSchema, MCP_COLUMNS } from "./schema.js";
import { getDefaultDateRange, lastDayOfMonth, fmtDate, pad2, renderTable, getDataDir } from "./utils.js";

// ============================ 常量 ============================

const MCP_URL = process.env.TZZB_MCP_URL || "https://tzzb.10jqka.com.cn/mcp";
const TOKEN_URL = "https://tzzb.10jqka.com.cn/oauth2/token";
const CRED_FILE = process.env.TZZB_MCP_CRED_FILE || join(homedir(), ".claude", ".credentials.json");
const SERVER_MATCH = "tzzb.10jqka.com.cn/mcp";
const PROTOCOL_VERSION = "2025-06-18";
const PAGE_SIZE = 1000;
const REQUEST_MIN_INTERVAL_MS = 500;   // 分页串行最小间隔， polite 限流
const TOKEN_SKEW_MS = 60_000;          // 到期前 60s 即刷新，避免长同步中途失效
const MAX_PAGES = 2000;                // 分页安全上限，防御 maxPage 异常导致死循环
const INSERT_BATCH_SIZE = 500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const truncate = (s, n = 200) => String(s ?? "").slice(0, n);
const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const int = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : 0; };
const str = (v) => (v === null || v === undefined ? null : String(v));
const fmtTs = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
  + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;

// ============================ OAuth 凭据 ============================

let credEntry = null;      // 当前 TZZB 凭据条目（含 accessToken/refreshToken/expiresAt）
let credKey = null;        // mcpOAuth 下的键
let backedUp = false;

function loadCredential() {
  let cred;
  try {
    cred = JSON.parse(fs.readFileSync(CRED_FILE, "utf8"));
  } catch (e) {
    throw new Error(`无法读取 Claude Code 凭据文件 ${CRED_FILE}: ${e.message}`);
  }
  const oauth = cred.mcpOAuth || {};
  // 同名可能有两条（小写 tzzb 为空壳、大写 TZZB 带 token）；选带 refreshToken 的那条
  const candidates = Object.entries(oauth).filter(([, v]) =>
    v && typeof v.serverUrl === "string" && v.serverUrl.includes(SERVER_MATCH) && v.refreshToken);
  if (candidates.length === 0) {
    throw new Error(`未在 ${CRED_FILE} 找到带 refresh token 的 TZZB MCP 授权。`
      + `请先在 Claude Code 里 /mcp 认证 TZZB（${MCP_URL}）后重试。`);
  }
  // 优先取最近到期（最新）的一条
  candidates.sort((a, b) => (b[1].expiresAt || 0) - (a[1].expiresAt || 0));
  [credKey, credEntry] = candidates[0];
}

/** 原子回写：重读最新文件→只更新 TZZB 条目→临时文件+rename，保留 0600 权限，首次写前备份 */
function persistCredential() {
  const fresh = JSON.parse(fs.readFileSync(CRED_FILE, "utf8"));
  if (!backedUp) {
    const bak = `${CRED_FILE}.bak-sync-tzzb-mcp-${Date.now()}`;
    fs.copyFileSync(CRED_FILE, bak);
    try { fs.chmodSync(bak, 0o600); } catch { /* noop */ }
    backedUp = true;
  }
  fresh.mcpOAuth = fresh.mcpOAuth || {};
  fresh.mcpOAuth[credKey] = credEntry;
  const tmp = `${CRED_FILE}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(fresh, null, 2));
  try { fs.chmodSync(tmp, 0o600); } catch { /* noop */ }
  fs.renameSync(tmp, CRED_FILE);
}

async function refreshAccessToken() {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: credEntry.refreshToken,
      client_id: credEntry.clientId,
    }),
  });
  const text = await res.text();
  let tok;
  try { tok = JSON.parse(text); } catch { tok = null; }
  if (!res.ok || !tok?.access_token) {
    throw new Error(`TZZB MCP 刷新授权失败（HTTP ${res.status}: ${truncate(tok?.error || text)}）。`
      + `refresh token 可能已失效，请在 Claude Code 里 /mcp 重新认证 TZZB 后重试。`);
  }
  credEntry.accessToken = tok.access_token;
  if (tok.refresh_token) credEntry.refreshToken = tok.refresh_token;   // 旋转
  if (tok.expires_in) credEntry.expiresAt = Date.now() + tok.expires_in * 1000;
  if (tok.scope) credEntry.scope = tok.scope;
  persistCredential();
}

/** 仅在缺失/临近过期时刷新 */
async function ensureToken() {
  if (!credEntry.accessToken || Date.now() >= (credEntry.expiresAt || 0) - TOKEN_SKEW_MS) {
    await refreshAccessToken();
  }
}

// ============================ MCP 客户端 ============================

let sessionId = null;

function parseBody(text, ctype) {
  if (ctype && ctype.includes("text/event-stream")) {
    const out = [];
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const d = line.slice(5).trim();
        if (d && d !== "[DONE]") { try { out.push(JSON.parse(d)); } catch { /* noop */ } }
      }
    }
    return out.length === 1 ? out[0] : out;
  }
  try { return JSON.parse(text); } catch { return text; }
}

async function rpc(method, params, notification = false) {
  const headers = {
    Authorization: `Bearer ${credEntry.accessToken}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;
  const payload = { jsonrpc: "2.0", method };
  if (!notification) payload.id = Math.floor(Math.random() * 1e9);
  if (params !== undefined) payload.params = params;
  const res = await fetch(MCP_URL, { method: "POST", headers, body: JSON.stringify(payload) });
  const sid = res.headers.get("mcp-session-id");
  if (sid) sessionId = sid;
  const text = await res.text();
  return { status: res.status, body: parseBody(text, res.headers.get("content-type")), raw: text };
}

async function initialize() {
  const res = await rpc("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "sync-tzzb-mcp", version: "1.0.0" },
  });
  if (res.status !== 200 || res.body?.error) {
    throw new Error(`MCP initialize 失败（HTTP ${res.status}）: ${truncate(res.body?.error?.message || res.raw)}`);
  }
  await rpc("notifications/initialized", {}, true);
}

const isSessionError = (body) =>
  body?.error && /session/i.test(body.error.message || "");

function toolResult(result) {
  if (result?.structuredContent != null) return result.structuredContent;
  const content = result?.content;
  const text = Array.isArray(content) ? content.map((c) => c.text || "").join("\n") : "";
  try { return JSON.parse(text); } catch { return { _text: text }; }
}

/** 调工具：自动确保授权/会话；401→刷新重试，会话失效→重初始化重试（各一次） */
async function callTool(name, args) {
  for (let attempt = 0; attempt < 2; attempt++) {
    await ensureToken();
    if (!sessionId) await initialize();
    const res = await rpc("tools/call", { name, arguments: args });
    if (res.status === 401) { await refreshAccessToken(); sessionId = null; continue; }
    if (res.status === 404 || isSessionError(res.body)) { sessionId = null; continue; }
    if (res.status !== 200) throw new Error(`MCP HTTP ${res.status}: ${truncate(res.raw)}`);
    if (res.body?.error) throw new Error(`MCP 错误 ${res.body.error.code}: ${res.body.error.message}`);
    const result = res.body?.result;
    if (result?.isError) throw new Error(`工具 ${name} 返回错误: ${truncate(JSON.stringify(toolResult(result)))}`);
    return toolResult(result);
  }
  throw new Error(`工具 ${name} 调用失败：刷新授权/重建会话后仍不可用`);
}

// ============================ 账户 & 流水 ============================

const GROUP_PARAM = { fund_key: "fundKey", rzrq_fund_key: "rzrqFundKey", manual_id: "manualId" };

/** promptAccountSelection → 股票账户列表（fund_key/rzrq_fund_key/manual_id；基金账户不在此工具范围） */
async function fetchAccounts() {
  const data = await callTool("promptAccountSelection", { scope: "all" });
  const accounts = [];
  for (const [group, param] of Object.entries(GROUP_PARAM)) {
    for (const item of data?.[group] || []) {
      if (!item?.id) continue;
      accounts.push({
        accountId: String(item.id),
        name: item.name || String(item.id),
        group,
        param: item.param || param,
        lastSync: item.lastSyncTime || null,
      });
    }
  }
  return accounts;
}

/** 分页拉取单账户资金流水，返回 MCP 原始行数组 */
async function fetchMoneyHistory(account, startDate, endDate) {
  const rows = [];
  let page = 1;
  let maxPage = 1;
  let pages = 0;
  while (page <= maxPage && page <= MAX_PAGES) {
    const args = {
      page: String(page), count: String(PAGE_SIZE), startDate, endDate,
      fundKey: "", rzrqFundKey: "", manualId: "",
    };
    args[account.param] = account.accountId;
    const data = await callTool("queryMoneyHistory", args);
    maxPage = Number(data?.maxPage) || 1;
    const list = data?.list || [];
    pages = page;
    rows.push(...list);
    if (list.length === 0) break;
    page += 1;
    if (page <= maxPage) await sleep(REQUEST_MIN_INTERVAL_MS);
  }
  return { rows, pages };
}

// ============================ 规范化 ============================

/**
 * MCP 原始行 → 暂存表行。原样保留全部 MCP 字段（raw_json 存原始 JSON），
 * 另加账户上下文与代理主键 row_id（内容哈希 + 同内容序号，保证同日同代码多笔不塌缩、重跑幂等）。
 */
function normalizeRows(account, rawRows, syncedAt) {
  const occurrence = new Map();
  return rawRows.map((raw) => {
    const rawJson = JSON.stringify(raw);
    const occ = occurrence.get(rawJson) || 0;
    occurrence.set(rawJson, occ + 1);
    const rowId = createHash("sha1")
      .update(`${account.accountId}|${account.group}|${rawJson}|${occ}`).digest("hex");
    return {
      row_id: rowId,
      account_id: account.accountId,
      account_name: account.name,
      account_group: account.group,
      account_type: str(raw.accountType),
      code: str(raw.stockCode),
      name: str(raw.stockName),
      op_name: str(raw.opName),
      entry_date: str(raw.entryDate),          // yyyy-MM-dd，日粒度
      entry_price: num(raw.entryPrice),
      entry_count: int(raw.entryCount),
      entry_cost: num(raw.entryCost),
      entry_money: num(raw.entryMoney),
      commission: num(raw.commission),
      commission_rate: str(raw.commissionRate),
      transfer_fee: num(raw.transferFee),
      transfer_fee_rate: str(raw.transferFeeRate),
      fee_total: num(raw.feeTotal),
      valid: str(raw.valid),
      remark: str(raw.remark),
      future: str(raw.future),
      account_last_sync: account.lastSync,
      synced_at: syncedAt,
      raw_json: rawJson,
    };
  });
}

// ============================ 写库 ============================

/** 按(账户,区间)事务性 delete + 批量 insert：重跑同一区间幂等，且保留同日同代码多笔 */
async function writeRows(perAccount, startDate, endDate) {
  const dStart = fmtDate(startDate);
  const dEnd = fmtDate(endDate);
  let written = 0;
  let dbPath = "";
  await withDb(async (db) => {
    dbPath = db.getDbPath();
    await ensureMcpSchema(db);
    await db.run("BEGIN TRANSACTION");
    try {
      for (const { account, rows } of perAccount) {
        await db.run(
          `DELETE FROM ${TABLE.TRADE_RECORD_MCP} WHERE account_id = ? AND entry_date BETWEEN ? AND ?`,
          [account.accountId, dStart, dEnd],
        );
        for (let i = 0; i < rows.length; i += INSERT_BATCH_SIZE) {
          const batch = rows.slice(i, i + INSERT_BATCH_SIZE);
          const placeholders = batch.map(() => `(${MCP_COLUMNS.map(() => "?").join(",")})`).join(",");
          await db.run(
            `INSERT OR REPLACE INTO ${TABLE.TRADE_RECORD_MCP} (${MCP_COLUMNS.join(",")}) VALUES ${placeholders}`,
            batch.flatMap((r) => MCP_COLUMNS.map((c) => r[c])),
          );
        }
        written += rows.length;
      }
      await db.run("COMMIT");
    } catch (e) {
      try { await db.run("ROLLBACK"); } catch { /* noop */ }
      throw e;
    }
  });
  return { written, dbPath };
}

// ============================ 参数 ============================

function normalizeDate(value, label) {
  const digits = String(value).replace(/-/g, "");
  if (!/^\d{8}$/.test(digits)) throw new Error(`${label} 日期格式应为 YYYYMMDD，当前为 "${value}"`);
  return digits;
}

function resolveRange(opts) {
  if (opts.start) {
    const startDate = normalizeDate(opts.start, "start");
    const endDate = opts.end ? normalizeDate(opts.end, "end")
      : startDate.slice(0, 6) + lastDayOfMonth(startDate.slice(0, 6));
    if (endDate < startDate) throw new Error(`end(${endDate}) 早于 start(${startDate})`);
    return { startDate, endDate };
  }
  if (opts.end) throw new Error("只指定 end 时无法确定起始日期，请同时指定 start");
  return getDefaultDateRange();
}

function parseArgs() {
  const args = extractDbFlag(process.argv.slice(2));
  const opts = { start: null, end: null, account: null, dryRun: false };
  let i = -1;
  const take = (flag) => {
    const v = args[++i];
    if (v === undefined || v.startsWith("--")) { console.error(`错误: ${flag} 缺少参数值`); process.exit(1); }
    return v;
  };
  while (i < args.length - 1) {
    switch (args[++i]) {
      case "--start": opts.start = take("--start"); break;
      case "--end": opts.end = take("--end"); break;
      case "--account": {
        const v = take("--account");
        opts.account = ["all", "*", "全部"].includes(v.toLowerCase()) ? null : v;
        break;
      }
      case "--dry-run": opts.dryRun = true; break;
      case "--help": case "-h": printUsage(); process.exit(0); break;
      default: console.error(`错误: 未知参数 ${args[i]}（--help 查看用法）`); process.exit(1);
    }
  }
  return opts;
}

function printUsage() {
  console.log(`用法: node sync-tzzb-mcp.js [options]

通过 TZZB MCP（caishen-mcp）把同花顺股票交易流水导入 DuckDB 暂存表 t_trade_record_mcp。
独立脚本，纯 HTTP + OAuth，不需要浏览器/opencli。

选项:
  --start <YYYYMMDD|YYYY-MM-DD>  开始日期（默认当月 1 号）
  --end   <YYYYMMDD|YYYY-MM-DD>  结束日期（默认当月最后一天；只给 start 时补到该月末）
  --account <账户名>             按账户名模糊过滤；默认全部（all/* /全部 亦为全部）
  --dry-run                      只拉取与解析，不写库
  --db <path>                    覆盖数据库路径（= STOCK_DB_OVERRIDE，隔离测试用）
  -h, --help                     显示帮助

口径声明:
  MCP queryMoneyHistory 是有损投影：只有 opName（无 op 码）、只有 entryDate（日粒度，无
  entry_time）、无 market_code/oid。本表原样保留 MCP 字段（含 raw_json），仅供查询/对账，
  不参与买卖配对与网格收益，也不触碰 t_trade_record。要进收益链路请用 opencli stock sync-tzzb。

授权:
  复用 Claude Code 的 TZZB MCP OAuth（~/.claude/.credentials.json，可用 TZZB_MCP_CRED_FILE 覆盖）。
  access token 约 5 分钟过期、refresh token 会旋转；脚本到期自动刷新并原子回写同一凭据文件
  （带备份），与 Claude Code 共用同一份授权。refresh 失效时请在 Claude Code /mcp 重新认证 TZZB。

示例:
  node sync-tzzb-mcp.js                                  # 全部账户当月
  node sync-tzzb-mcp.js --start 20261001 --end 20261031  # 指定区间
  node sync-tzzb-mcp.js --account 国泰-冯 --dry-run       # 单账户只解析不写库
  node sync-tzzb-mcp.js --db /tmp/test.db                # 写隔离测试库`);
}

// ============================ 主逻辑 ============================

async function main() {
  const opts = parseArgs();
  const { startDate, endDate } = resolveRange(opts);
  const dbPathDisplay = process.env.STOCK_DB_OVERRIDE || join(getDataDir(), "stock.db");

  console.log(`TZZB MCP 同步：${startDate} ~ ${endDate}${opts.dryRun ? "（dry-run，不写库）" : ""}`);
  console.log(`目标表：${TABLE.TRADE_RECORD_MCP}（MCP 暂存，日粒度/仅 opName，不进收益链路）`);
  console.log(`数据库：${dbPathDisplay}`);

  loadCredential();
  await ensureToken();

  let accounts = await fetchAccounts();
  if (opts.account) accounts = accounts.filter((a) => a.name.includes(opts.account));
  if (accounts.length === 0) {
    console.error(opts.account
      ? `错误: 没有匹配账户名 "${opts.account}" 的股票账户`
      : "错误: MCP 未返回任何股票账户（fund_key/rzrq_fund_key/manual_id），请确认授权账号");
    process.exit(1);
  }
  console.log(`账户：${accounts.map((a) => `${a.name}(${a.group})`).join("、")}`);

  const syncedAt = fmtTs(new Date());
  const perAccount = [];
  const summary = [];
  let fetchedTotal = 0;
  for (const account of accounts) {
    try {
      const { rows: rawRows, pages } = await fetchMoneyHistory(account, startDate, endDate);
      const rows = normalizeRows(account, rawRows, syncedAt);
      fetchedTotal += rows.length;
      perAccount.push({ account, rows });
      summary.push([account.name, account.group, String(pages), String(rows.length), account.lastSync || "—"]);
      console.log(`  ${account.name}: 拉取 ${rows.length} 条（${pages} 页）`);
    } catch (e) {
      summary.push([account.name, account.group, "0", "0", `错误: ${e.message}`]);
      console.error(`  ${account.name} 同步失败: ${e.message}`);
    }
  }

  console.log("\n" + renderTable(["账户", "分组", "页数", "拉取条数", "最后同步/备注"], summary));

  const failed = summary.filter((r) => r[4].startsWith("错误"));
  if (opts.dryRun) {
    console.log(`\ndry-run 完成：共解析 ${fetchedTotal} 条，未写库。`);
  } else {
    const { written, dbPath } = await writeRows(perAccount, startDate, endDate);
    console.log(`\n写入完成：${written} 条 → ${TABLE.TRADE_RECORD_MCP} @ ${dbPath}`);
    console.log("（按账户+区间覆盖写入，重跑幂等；同日同代码多笔按内容序号保留，不塌缩）");
  }
  if (failed.length > 0) {
    console.error(`\n注意：${failed.length}/${accounts.length} 个账户出错，其余已处理。`);
    process.exit(1);
  }
  console.log("提示：本表为 MCP 有损暂存（无 op 码/无 entry_time），不参与配对与收益；进收益链路请用 opencli stock sync-tzzb。");
}

try {
  await main();
} catch (e) {
  console.error("TZZB MCP 同步失败:", e.message);
  process.exit(1);
}