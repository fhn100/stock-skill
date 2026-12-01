#!/usr/bin/env node

/**
 * 纯函数自测（不碰数据库）
 * 用法: node --test selftest.js
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { lifoMatch, fifoMatch, psfMatch, netMoneyOf, matchMoneyOf } from "./business.js";
import { OP } from "./constants.js";
import { TRADE_COLUMNS, TRADE_RECORD_DDL, TRADE_MATCHED_DDL } from "./schema.js";
import { monthRange, lastDayOfMonth, displayWidth, renderTable, maskAccountName } from "./utils.js";

/** 构造一条流水：time 为 "YYYY-MM-DD HH:MM:SS" */
const trade = (op, id, time, money, { count = 100, code = "600000", account = "A", fee = 0, commission = 0 } = {}) => ({
  op,
  history_id: id,
  account_id: account,
  code,
  entry_count: count,
  entry_money: money,
  transfer_fee: fee,
  commission,
  entry_ts: new Date(time.replace(" ", "T") + "Z"),
  netMoney: netMoneyOf({ op, entry_money: money, transfer_fee: fee, commission }),
  matchMoney: matchMoneyOf({ op, entry_money: money, transfer_fee: fee, commission }, true),
});

// ============================ LIFO 匹配（后入先出，成交配对视图） ============================

test("LIFO：同一卖出取时间最新且盈利的买入", () => {
  const buys = [
    trade(OP.BUY, "b1", "2026-01-01 10:00:00", 900),
    trade(OP.BUY, "b2", "2026-01-05 10:00:00", 950),
  ];
  const sells = [trade(OP.SELL, "s1", "2026-01-10 10:00:00", 1000)];
  const pairs = lifoMatch(buys, sells);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].buy.history_id, "b2");
});

test("LIFO：无盈利不配对", () => {
  const buys = [trade(OP.BUY, "b1", "2026-01-01 10:00:00", 1100)];
  const sells = [trade(OP.SELL, "s1", "2026-01-10 10:00:00", 1000)];
  assert.equal(lifoMatch(buys, sells).length, 0);
});

test("LIFO：先卖后买不配对", () => {
  const buys = [trade(OP.BUY, "b1", "2026-02-01 10:00:00", 900)];
  const sells = [trade(OP.SELL, "s1", "2026-01-10 10:00:00", 1000)];
  assert.equal(lifoMatch(buys, sells).length, 0);
});

test("LIFO：同时间戳买卖可配对：history_id 不影响跨类型可用性", () => {
  const buys = [trade(OP.BUY, "zzz", "2026-01-10 10:00:00", 900)];
  const sells = [trade(OP.SELL, "aaa", "2026-01-10 10:00:00", 1000)];
  const pairs = lifoMatch(buys, sells);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].buy.history_id, "zzz");
});

test("LIFO：分组隔离：代码/数量/账户不同均不互配", () => {
  const buys = [
    trade(OP.BUY, "b1", "2026-01-01 10:00:00", 900, { code: "000001" }),
    trade(OP.BUY, "b2", "2026-01-01 10:00:00", 900, { count: 200 }),
    trade(OP.BUY, "b3", "2026-01-01 10:00:00", 900, { account: "B" }),
  ];
  const sells = [trade(OP.SELL, "s1", "2026-01-10 10:00:00", 1000)];
  assert.equal(lifoMatch(buys, sells).length, 0);
});

test("一笔买入只配一笔卖出", () => {
  const buys = [trade(OP.BUY, "b1", "2026-01-01 10:00:00", 900)];
  const sells = [
    trade(OP.SELL, "s1", "2026-01-10 10:00:00", 1000),
    trade(OP.SELL, "s2", "2026-01-11 10:00:00", 1000),
  ];
  const pairs = lifoMatch(buys, sells);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].sell.history_id, "s1");
});

// ============================ FIFO 匹配（先入先出，盈亏计算视图） ============================

test("FIFO：同一卖出取时间最早且盈利的买入", () => {
  const buys = [
    trade(OP.BUY, "b1", "2026-01-01 10:00:00", 900),
    trade(OP.BUY, "b2", "2026-01-05 10:00:00", 950),
  ];
  const sells = [trade(OP.SELL, "s1", "2026-01-10 10:00:00", 1000)];
  const pairs = fifoMatch(buys, sells);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].buy.history_id, "b1");  // FIFO 取最早的买入
});

test("FIFO：无盈利不配对", () => {
  const buys = [trade(OP.BUY, "b1", "2026-01-01 10:00:00", 1100)];
  const sells = [trade(OP.SELL, "s1", "2026-01-10 10:00:00", 1000)];
  assert.equal(fifoMatch(buys, sells).length, 0);
});

test("FIFO：先卖后买不配对", () => {
  const buys = [trade(OP.BUY, "b1", "2026-02-01 10:00:00", 900)];
  const sells = [trade(OP.SELL, "s1", "2026-01-10 10:00:00", 1000)];
  assert.equal(fifoMatch(buys, sells).length, 0);
});

test("FIFO：多笔卖出按时间顺序依次配对最早可用买入", () => {
  const buys = [
    trade(OP.BUY, "b1", "2026-01-01 10:00:00", 900),
    trade(OP.BUY, "b2", "2026-01-05 10:00:00", 950),
  ];
  const sells = [
    trade(OP.SELL, "s1", "2026-01-10 10:00:00", 1000),  // 配 b1（最早）
    trade(OP.SELL, "s2", "2026-01-11 10:00:00", 1050),  // 配 b2（b1 已用）
  ];
  const pairs = fifoMatch(buys, sells);
  assert.equal(pairs.length, 2);
  assert.equal(pairs[0].buy.history_id, "b1");
  assert.equal(pairs[0].sell.history_id, "s1");
  assert.equal(pairs[1].buy.history_id, "b2");
  assert.equal(pairs[1].sell.history_id, "s2");
});

test("FIFO vs LIFO：同一场景配对结果不同", () => {
  const buys = [
    trade(OP.BUY, "b1", "2026-01-01 10:00:00", 900),
    trade(OP.BUY, "b2", "2026-01-05 10:00:00", 950),
  ];
  const sells = [trade(OP.SELL, "s1", "2026-01-10 10:00:00", 1000)];
  const lifoPairs = lifoMatch(buys, sells);
  const fifoPairs = fifoMatch(buys, sells);
  assert.equal(lifoPairs[0].buy.history_id, "b2");  // LIFO 取最新的
  assert.equal(fifoPairs[0].buy.history_id, "b1");  // FIFO 取最早的
});

// ============================ PSF 匹配（价差最小优先，不限时间） ============================

test("PSF：先卖后买可配对（不限时间）", () => {
  const buys = [trade(OP.BUY, "b1", "2026-02-01 10:00:00", 900)];
  const sells = [trade(OP.SELL, "s1", "2026-01-10 10:00:00", 1000)];
  const pairs = psfMatch(buys, sells);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].buy.history_id, "b1");
  assert.equal(pairs[0].sell.history_id, "s1");
});

test("PSF：价差最小优先", () => {
  const buys = [
    trade(OP.BUY, "b1", "2026-01-01 10:00:00", 800),  // spread = 200
    trade(OP.BUY, "b2", "2026-01-02 10:00:00", 950),  // spread = 50 (closest)
  ];
  const sells = [trade(OP.SELL, "s1", "2026-01-10 10:00:00", 1000)];
  const pairs = psfMatch(buys, sells);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].buy.history_id, "b2");  // should pick b2 (closest price)
});

test("PSF：无盈利不配对", () => {
  const buys = [trade(OP.BUY, "b1", "2026-01-01 10:00:00", 1100)];
  const sells = [trade(OP.SELL, "s1", "2026-01-10 10:00:00", 1000)];
  assert.equal(psfMatch(buys, sells).length, 0);
});

test("PSF：每条记录只能匹配一次", () => {
  const buys = [trade(OP.BUY, "b1", "2026-01-01 10:00:00", 900)];
  const sells = [
    trade(OP.SELL, "s1", "2026-01-10 10:00:00", 1000),
    trade(OP.SELL, "s2", "2026-01-11 10:00:00", 1000),
  ];
  const pairs = psfMatch(buys, sells);
  assert.equal(pairs.length, 1);  // only one pair, b1 used once
});

test("PSF：多买多卖按价差贪心匹配", () => {
  const buys = [
    trade(OP.BUY, "b1", "2026-01-01 10:00:00", 900),
    trade(OP.BUY, "b2", "2026-01-02 10:00:00", 950),
  ];
  const sells = [
    trade(OP.SELL, "s1", "2026-01-10 10:00:00", 1000),  // best match: b2 (spread 50)
    trade(OP.SELL, "s2", "2026-01-11 10:00:00", 1050),  // best match: b1 (spread 150) after b2 used
  ];
  const pairs = psfMatch(buys, sells);
  assert.equal(pairs.length, 2);
  // s1 should match b2 (smallest spread 50)
  const s1Pair = pairs.find(p => p.sell.history_id === "s1");
  assert.equal(s1Pair.buy.history_id, "b2");
  // s2 should match b1 (only remaining)
  const s2Pair = pairs.find(p => p.sell.history_id === "s2");
  assert.equal(s2Pair.buy.history_id, "b1");
});

// ============================ 净额口径 ============================

test("净额：买入加费、卖出减费", () => {
  assert.equal(netMoneyOf(trade(OP.BUY, "b", "2026-01-01 00:00:00", 1000, { fee: 1, commission: 5 })), 1006);
  assert.equal(netMoneyOf(trade(OP.SELL, "s", "2026-01-01 00:00:00", 1000, { fee: 1, commission: 5 })), 994);
});

test("过户费等于成交额视为脏数据，按 0 费用处理", () => {
  assert.equal(netMoneyOf({ op: OP.SELL, entry_money: 1000, transfer_fee: 1000, commission: 5 }), 995);
});

test("毛额口径忽略费用", () => {
  const t = { op: OP.BUY, entry_money: 1000, transfer_fee: 1, commission: 5 };
  assert.equal(matchMoneyOf(t, false), 1000);
  assert.equal(matchMoneyOf(t, true), 1006);
});

// ============================ 日期工具 ============================

test("monthRange 含端点并可跨年", () => {
  assert.deepEqual(monthRange("2026-01", "2026-03"), ["2026-01", "2026-02", "2026-03"]);
  assert.deepEqual(monthRange("2025-11", "2026-02"), ["2025-11", "2025-12", "2026-01", "2026-02"]);
  assert.deepEqual(monthRange("2026-05", "2026-01"), []);
});

test("lastDayOfMonth 处理闰年与两种入参", () => {
  assert.equal(lastDayOfMonth("2028-02"), "29");
  assert.equal(lastDayOfMonth("2026-02"), "28");
  assert.equal(lastDayOfMonth("202611"), "30");
  assert.throws(() => lastDayOfMonth("2026-13"), /月份非法/);
});

// ============================ 表格与脱敏 ============================

test("renderTable 前列对齐、末列不补尾随空格（CJK 按 2 列计算）", () => {
  const rows = [
    ["国泰-冯*", "药明生物", "5020.87"],
    ["建投-陈*", "有色金属ETF南方", "403.26"],
  ];
  const out = renderTable(["账户", "股票名称", "总收益"], rows);
  const lines = out.split("\n");

  // 每行末列之前的显示宽度必须一致 = 前列已按最大宽度补齐
  const offsetOf = (line, lastCell) => displayWidth(line.slice(0, line.length - lastCell.length));
  const offsets = rows.map((r) => offsetOf(lines.find((l) => l.endsWith(r[2])), r[2]));
  offsets.push(offsetOf(lines[1], "总收益"));
  assert.equal(new Set(offsets).size, 1, `前列未对齐: ${offsets}`);

  assert.ok(!out.split("\n").some((l) => l !== l.trimEnd()), "不应有尾随空格");
  assert.equal(displayWidth(lines[0]), Math.max(...lines.map(displayWidth)));
});

test("maskAccountName 只保留姓", () => {
  assert.equal(maskAccountName("国泰-冯海年"), "国泰-冯**");
  assert.equal(maskAccountName(""), "未知账户");
});

// ============================ Schema 漂移守卫 ============================

/**
 * 从 CREATE TABLE DDL 提取列名集合（跳过 PRIMARY/UNIQUE/FOREIGN/CHECK/CONSTRAINT 约束项）
 * @param {string} ddl 从 "CREATE TABLE" 起的片段
 */
function parseColumnNames(ddl) {
  const start = ddl.indexOf("(");
  if (start < 0) return null;
  let depth = 0, end = -1;
  for (let i = start; i < ddl.length; i++) {
    if (ddl[i] === "(") depth++;
    else if (ddl[i] === ")") { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) return null;
  const body = ddl.slice(start + 1, end);
  const pieces = [];
  let cur = "", d = 0;
  for (const ch of body) {
    if (ch === "(") d++;
    if (ch === ")") d--;
    if (ch === "," && d === 0) { pieces.push(cur); cur = ""; }
    else cur += ch;
  }
  pieces.push(cur);
  return pieces
    .map((p) => p.trim())
    .filter((p) => p && !/^(PRIMARY|UNIQUE|FOREIGN|CHECK|CONSTRAINT)\b/i.test(p))
    .map((p) => p.split(/\s+/)[0].replace(/^"(.*)"$/, "$1"));
}

/** 提取 sync-common.js 源码里各 CREATE TABLE 的列名，按占位符 TABLE.XXX 归类 */
function parseSyncTables(src) {
  const out = {};
  for (const idx of [...src.matchAll(/CREATE TABLE IF NOT EXISTS/g)].map((m) => m.index)) {
    const header = src.slice(idx, src.indexOf("(", idx));
    const key = /TABLE\.(\w+)/.exec(header)?.[1];
    if (key) out[key] = parseColumnNames(src.slice(idx));
  }
  return out;
}

const sorted = (arr) => [...arr].sort();
const sameSet = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

test("schema.js 与 sync-common.js 建表列集合一致（漂移守卫）", () => {
  const syncPath = path.join(import.meta.dirname, "..", "resources", "stock", "sync-common.js");
  const syncTables = parseSyncTables(fs.readFileSync(syncPath, "utf8"));

  const schemaTrade = parseColumnNames(TRADE_RECORD_DDL);
  const schemaMatched = parseColumnNames(TRADE_MATCHED_DDL);
  assert.ok(schemaTrade && syncTables.TRADE_RECORD, "未能解析出 t_trade_record DDL");
  assert.ok(schemaMatched && syncTables.TRADE_MATCHED, "未能解析出 t_trade_matched_record DDL");

  assert.ok(sameSet(schemaTrade, syncTables.TRADE_RECORD),
    `t_trade_record 列漂移:\n schema=${sorted(schemaTrade)}\n sync=${sorted(syncTables.TRADE_RECORD)}`);
  assert.ok(sameSet(schemaMatched, syncTables.TRADE_MATCHED),
    `t_trade_matched_record 列漂移:\n schema=${sorted(schemaMatched)}\n sync=${sorted(syncTables.TRADE_MATCHED)}`);
});

test("schema.js TRADE_COLUMNS 与建表列集合一致", () => {
  assert.ok(sameSet(TRADE_COLUMNS, parseColumnNames(TRADE_RECORD_DDL)));
});

// ============================ 插件拆分：共用导出导入一致性 ============================

/**
 * 命令文件从 sync-common.js 解构导入共用导出。漏写一个名字（如 DB_PATH）node --check
 * 查不出来，要等运行到那一行才炸 ReferenceError（sync-schwab 曾在拉完数据后报错），
 * 这里做静态比对兜底。
 */
test("sync 命令文件已导入所有引用的 sync-common 导出", () => {
  const pluginDir = path.join(import.meta.dirname, "..", "resources", "stock");
  const commonSrc = fs.readFileSync(path.join(pluginDir, "sync-common.js"), "utf8");
  const exportNames = [...commonSrc.matchAll(/^export (?:async )?(?:function|const) (\w+)/gm)].map((m) => m[1]);
  assert.ok(exportNames.length >= 10, `sync-common.js 导出解析异常: ${exportNames.join(",")}`);

  // 注释里也会提到导出名（如 TRADE_COLUMNS），按行剥掉注释再判断引用
  const stripCommentLines = (src) => src.split("\n")
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");

  for (const file of ["sync-tzzb.js", "sync-schwab.js"]) {
    const src = fs.readFileSync(path.join(pluginDir, file), "utf8");
    const importBlock = /import\s*\{([^{}]*)\}\s*from\s*["']\.\/sync-common\.js["']/.exec(src)?.[1];
    assert.ok(importBlock, `${file} 未找到 sync-common 导入`);
    const imported = new Set(importBlock.split(",").map((s) => s.trim()).filter(Boolean));
    const code = stripCommentLines(src);
    const missing = exportNames.filter((name) =>
      new RegExp(`\\b${name}\\b`).test(code) && !imported.has(name));
    assert.deepEqual(missing, [], `${file} 漏导入: ${missing.join(", ")}`);
  }
});

// ============================ 美股（嘉信）同步：纯函数守卫 ============================

/**
 * 美股交易记录唯一的写入路径是 opencli stock sync-schwab，被测逻辑就在插件脚本
 * resources/stock/sync-schwab.js 里（导出的 schwabPure）。插件依赖未安装时跳过，不拖累其它用例。
 */
const schwab = await import(new URL("../resources/stock/sync-schwab.js", import.meta.url).href)
  .then((m) => m.schwabPure)
  .catch(() => null);
const schwabSkip = schwab ? false : "未能加载 resources/stock/sync-schwab.js（先在 resources/stock 下 npm install）";

// 2026-10-21 TSLA 卖出 1 股 @390：历史 CSV 导入时代的既有主键。公式本身是回归红线——
// 一改就会为同一批成交生成新键、与旧记录并存导致收益翻倍，所以这几个值不是随手写的样例。
const GOLDEN_SELL_1_390 = "c89fb934437da3f7da870c4a";

test("history_id 与 account_id 公式未漂移（与库中既有美股记录同一主键）", { skip: schwabSkip }, () => {
  assert.equal(schwab.stableHistoryId("嘉信-冯", "2026-10-21 16:00:00", "TSLA", OP.SELL, 1, 390), GOLDEN_SELL_1_390);
  assert.equal(schwab.stableHistoryId("嘉信-冯", "2026-10-21 16:00:00", "TSLA", OP.SELL, 1, "390.00"), GOLDEN_SELL_1_390);
  // 数量或价格不同必须是不同主键
  assert.notEqual(schwab.stableHistoryId("嘉信-冯", "2026-10-21 16:00:00", "TSLA", OP.SELL, 2, 390), GOLDEN_SELL_1_390);
  assert.equal(schwab.schwabAccountId("嘉信-冯"), "US-c0e4a175de");
});

test("parseSchwabMoney 处理 $千分位、负号、括号；parseSchwabDate 兼容 as-of 后缀", { skip: schwabSkip }, () => {
  assert.equal(schwab.parseSchwabMoney("$1,234.56"), 1234.56);
  assert.equal(schwab.parseSchwabMoney("-$370.00"), -370);
  assert.equal(schwab.parseSchwabMoney("(1,234.56)"), -1234.56);
  assert.ok(Number.isNaN(schwab.parseSchwabMoney("")));
  assert.equal(schwab.parseSchwabDate("10/23/2026"), "2026-10-23");
  // MoneyLink 转账：接口给 "10/03/2025 as of 10/02/2025"，取前面的交易日
  assert.equal(schwab.parseSchwabDate("10/03/2025 as of 10/02/2025"), "2025-10-03");
  assert.equal(schwab.parseSchwabDate("2026-10-23"), null);
});

test("mapSchwabAction：买卖→1/2，派息→6，出入金→18/19，其它→99", { skip: schwabSkip }, () => {
  assert.equal(schwab.mapSchwabAction("Buy, Limit Price"), OP.BUY);
  assert.equal(schwab.mapSchwabAction("Sell, Stop"), OP.SELL);
  assert.equal(schwab.mapSchwabAction("Dividend Cash"), "6");
  assert.equal(schwab.mapSchwabAction("Journal In"), "18");
  assert.equal(schwab.mapSchwabAction("Transfer Out"), "19");
  assert.equal(schwab.mapSchwabAction("Margin Interest"), "99");
  assert.equal(schwab.mapSchwabAction(""), null);
});

test("normalizeSchwabTrade：schwabOrderId 做主键、卖出净额入 entry_money、现金流水回退哈希", { skip: schwabSkip }, () => {
  const ctx = { accountId: "US-c0e4a175de", accountName: "嘉信-冯", selectedAccountId: "10301685" };
  const { record, warning } = schwab.normalizeSchwabTrade({
    transactionDate: "10/22/2026", action: "Sell", symbol: "tsla", description: "TESLA INC",
    itemIssueId: "987654321", schwabOrderId: "123456789", shareQuantity: "3", executionPrice: "$387.00",
    feesAndCommission: "$0.01", amount: "$1160.97",
  }, ctx);
  assert.equal(warning, null);
  assert.equal(record.op, OP.SELL);
  assert.equal(record.code, "TSLA");
  assert.equal(record.entry_date_time, "2026-10-22 16:00:00"); // 接口无成交时间，统一按收盘时间
  assert.equal(record.entry_count, 3); // normalize 保留整笔；1 股拆分由 splitSchwabShares 负责
  assert.equal(record.entry_price, 387);
  assert.equal(record.entry_money, 1160.97); // amount 已是扣费后净额，整笔金额不除以数量
  // 主键 = 券商订单号；itemIssueId 与证券绑定、同股全部成交共用，不能当主键
  assert.equal(record.history_id, "123456789");
  assert.equal(record.commission, 0.01); // 费用 = feesAndCommission（用户已定口径）
  assert.equal(record.transfer_fee, 0);
  assert.equal(record.market_code, "US");
  assert.equal(record.account_id, "US-c0e4a175de");

  // schwabOrderId 为 0 / 缺失：回退 CSV| 哈希公式（现金流水的红线）
  const cash = schwab.normalizeSchwabTrade(
    { transactionDate: "09/29/2026", action: "Margin Interest", symbol: "", amount: "-$15.93" }, ctx);
  assert.ok(cash.record, "无 symbol 的现金流水应入库而不是跳过");
  assert.equal(cash.record.code, "");
  assert.equal(cash.record.op, "99");
  assert.equal(cash.record.entry_count, 0);
  assert.equal(cash.record.entry_money, 15.93);
  assert.equal(cash.record.name, "Margin Interest");
  assert.equal(
    cash.record.history_id,
    schwab.stableHistoryId("嘉信-冯", "2026-09-29 16:00:00", "", "99", 0, 0),
  );

  // MoneyLink 转账：as-of 日期可解析、无代码、无订单号 → 照常入库并回退哈希
  const moneylink = schwab.normalizeSchwabTrade({
    transactionDate: "10/03/2025 as of 10/02/2025", action: "MoneyLink Transfer",
    itemIssueId: "0", amount: "-$2,000.00", description: "FUNDS TRANSFER",
  }, ctx);
  assert.ok(moneylink.record, "MoneyLink Transfer 应入库");
  assert.equal(moneylink.record.entry_date, "2025-10-03");
  assert.equal(moneylink.record.entry_money, 2000);
  assert.equal(moneylink.warning, null); // 已知现金流水不报「未知交易类型」

  // 只有 itemIssueId、没有订单号 → 必须回退哈希（防止有人再拿 itemIssueId 当主键）
  const issueOnly = schwab.normalizeSchwabTrade({
    transactionDate: "10/22/2026", action: "Sell", symbol: "TSLA",
    itemIssueId: "1948561409", shareQuantity: "1", executionPrice: "$387.00", amount: "$386.99",
  }, ctx);
  assert.notEqual(issueOnly.record.history_id, "1948561409");
  assert.equal(
    issueOnly.record.history_id,
    schwab.stableHistoryId("嘉信-冯", "2026-10-22 16:00:00", "TSLA", OP.SELL, 1, 387),
  );

  const zeroOrder = schwab.normalizeSchwabTrade({
    transactionDate: "10/22/2026", action: "Sell", symbol: "TSLA",
    schwabOrderId: "0", shareQuantity: "1", executionPrice: "$387.00", amount: "$386.99",
  }, ctx);
  assert.equal(
    zeroOrder.record.history_id,
    schwab.stableHistoryId("嘉信-冯", "2026-10-22 16:00:00", "TSLA", OP.SELL, 1, 387),
  );
});

test("splitSchwabShares：qty>1 按 1 股拆分，主键加序号、金额与费用均摊且合计不变", { skip: schwabSkip }, () => {
  const ctx = { accountId: "US-c0e4a175de", accountName: "嘉信-冯", selectedAccountId: "10301685" };
  const { record } = schwab.normalizeSchwabTrade({
    transactionDate: "10/22/2026", action: "Sell", symbol: "TSLA", schwabOrderId: "123456789",
    shareQuantity: "3", executionPrice: "$387.00", feesAndCommission: "$0.01", amount: "$1160.97",
  }, ctx);
  const parts = schwab.splitSchwabShares(record);
  assert.equal(parts.length, 3);
  assert.deepEqual(parts.map((x) => x.history_id), ["123456789_1", "123456789_2", "123456789_3"]);
  for (const p of parts) {
    assert.equal(p.entry_count, 1);
    assert.equal(p.entry_price, 387);
    assert.equal(p.entry_money, 386.99);
    assert.equal(p.entry_cost, 386.99);
  }
  const sumMoney = schwab.round4(parts.reduce((s, x) => s + x.entry_money, 0));
  const sumFee = schwab.round4(parts.reduce((s, x) => s + x.commission, 0));
  assert.equal(sumMoney, 1160.97); // 尾差落在最后一条，拆分前后合计一致
  assert.equal(sumFee, 0.01);
  assert.deepEqual(parts.map((x) => x.commission), [0.0033, 0.0033, 0.0034]);

  // 无订单号的旧成交：基础哈希 + 序号（基础键按整笔 qty=N 生成，重跑稳定）
  const { record: old } = schwab.normalizeSchwabTrade({
    transactionDate: "10/22/2026", action: "Buy", symbol: "TSLA",
    shareQuantity: "2", executionPrice: "$300.00", amount: "$600.00",
  }, ctx);
  const oldParts = schwab.splitSchwabShares(old);
  assert.equal(oldParts.length, 2);
  assert.deepEqual(oldParts.map((x) => x.history_id), [`${old.history_id}_1`, `${old.history_id}_2`]);

  // qty=1 不加序号；现金流水不拆
  const { record: one } = schwab.normalizeSchwabTrade({
    transactionDate: "10/22/2026", action: "Buy", symbol: "TSLA", schwabOrderId: "555",
    shareQuantity: "1", executionPrice: "$300.00", amount: "$300.00",
  }, ctx);
  assert.equal(schwab.splitSchwabShares(one)[0].history_id, "555");
  const cash = schwab.normalizeSchwabTrade(
    { transactionDate: "09/29/2026", action: "Margin Interest", amount: "-$15.93" }, ctx).record;
  assert.equal(schwab.splitSchwabShares(cash).length, 1);
  assert.equal(schwab.splitSchwabShares(cash)[0].history_id, cash.history_id);
});

test("dedupeHistoryIds：同键重复 → base + x02，不多不少", { skip: schwabSkip }, () => {
  const id = "aaaa1111bbbb2222cccc3333";
  const recs = [{ history_id: id }, { history_id: id }, { history_id: "distinct000000000000" }];
  schwab.dedupeHistoryIds(recs);
  const ids = recs.map((x) => x.history_id);
  assert.equal(new Set(ids).size, 3);
  assert.ok(ids.includes(id));
  assert.ok(ids.some((x) => x.endsWith("x02")));
});

test("dedupeHistoryIds：拆股键去重保留 _序号 后缀", { skip: schwabSkip }, () => {
  const recs = [{ history_id: "123456789_1" }, { history_id: "123456789_1" }];
  schwab.dedupeHistoryIds(recs);
  assert.deepEqual(recs.map((x) => x.history_id), ["123456789_1", "123456789_1x02"]);
});

test("dropShadowSchwabTrades：订单号时有时无导致的同内容双键只保留一种", { skip: schwabSkip }, () => {
  const ctx = { accountId: "US-c0e4a175de", accountName: "嘉信-冯", selectedAccountId: "10301685" };
  const base = {
    transactionDate: "02/10/2026", action: "Sell", symbol: "TSLA",
    shareQuantity: "1", executionPrice: "$425.00", amount: "$425.00", feesAndCommission: "",
  };
  const withOrder = { ...schwab.normalizeSchwabTrade({ ...base, schwabOrderId: "1005383223451" }, ctx).record, history_id: "1005383223451" };
  const withHash = schwab.normalizeSchwabTrade({ ...base, schwabOrderId: "0" }, ctx).record; // 内容同、键为哈希

  // 库中已有订单号键：本次接口给哈希键 → 跳过，不新增第二条
  let out = schwab.dropShadowSchwabTrades([withHash], [withOrder]);
  assert.equal(out.records.length, 0);
  assert.equal(out.skipped, 1);

  // 库中只有哈希键：本次给订单号键 → 也跳过，避免同一笔出现两种键（收益翻倍）
  out = schwab.dropShadowSchwabTrades([withOrder], [withHash]);
  assert.equal(out.records.length, 0);
  assert.equal(out.skipped, 1);

  // 同一批里两种键并存：保留订单号键
  out = schwab.dropShadowSchwabTrades([withHash, withOrder], []);
  assert.equal(out.records.length, 1);
  assert.equal(out.records[0].history_id, "1005383223451");

  // 同一种键的重复内容（同日同价多笔独立委托）照常保留
  const twoOrders = {
    ...schwab.normalizeSchwabTrade({ ...base, schwabOrderId: "200" }, ctx).record,
    history_id: "200",
  };
  out = schwab.dropShadowSchwabTrades([withOrder, twoOrders], []);
  assert.equal(out.records.length, 2);
  assert.equal(out.skipped, 0);
});

// ============================ 嘉信登录态探测（login-schwab） ============================

/**
 * 探测逻辑在插件 resources/stock/login-schwab.js 里（导出的 schwabLoginPure）。
 * 这里只喂假 page：真实探测会导航到嘉信账户页，而连续探测/登录会触发嘉信反自动化，
 * 所以三种 URL 形态（有效 / 被踢回登录页 / 卡在中转域）必须在假对象上覆盖。
 */
const schwabLogin = await import(new URL("../resources/stock/login-schwab.js", import.meta.url).href)
  .then((m) => m.schwabLoginPure)
  .catch(() => null);
const loginSkip = schwabLogin ? false : "未能加载 resources/stock/login-schwab.js（先在 resources/stock 下 npm install）";

/** 假 page：按调用顺序吐出 urls（超出末位则重复），记录导航与等待，不联网 */
function stubSchwabPage(urls) {
  const seen = { goto: [], sleeps: [] };
  let i = 0;
  return {
    seen,
    goto: async (url) => { seen.goto.push(url); },
    evaluate: async () => urls[Math.min(i++, urls.length - 1)],
    sleep: async (s) => { seen.sleeps.push(s); },
  };
}

test("probeSchwabSession：连续 3 次停在账户页才判已登录，且只导航账户页、不读凭据", { skip: loginSkip }, async () => {
  const acct = "https://client.schwab.com/app/accounts/summary";
  const page = stubSchwabPage([acct, acct, acct]);
  const r = await schwabLogin.probeSchwabSession(page);
  assert.equal(r.loggedIn, true);
  assert.equal(r.url, acct);
  assert.deepEqual(page.seen.goto, [schwabLogin.ACCOUNTS_URL]);
  assert.equal(page.seen.sleeps.length, 2); // 3 次读取之间等待 2 次
});

test("probeSchwabSession：被踢回 /Areas/Access/Login?SessionTimeOut=y → 未登录且立即短路", { skip: loginSkip }, async () => {
  const page = stubSchwabPage(["https://client.schwab.com/Areas/Access/Login?SessionTimeOut=y", "x", "x"]);
  const r = await schwabLogin.probeSchwabSession(page);
  assert.equal(r.loggedIn, false);
  assert.match(r.url, /SessionTimeOut=y/);
  assert.equal(page.seen.sleeps.length, 0); // 命中登录页就不再轮询，省掉 2 秒
});

test("probeSchwabSession：停在 sws-gateway 中转域、读不到地址一律判未登录（不放死会话过去）", { skip: loginSkip }, async () => {
  const mid = await schwabLogin.probeSchwabSession(
    stubSchwabPage(["https://sws-gateway-nr.schwab.com/authorize?x=1", "https://sws-gateway-nr.schwab.com/authorize?x=1", "https://sws-gateway-nr.schwab.com/authorize?x=1"]),
  );
  assert.equal(mid.loggedIn, false);
  const blank = await schwabLogin.probeSchwabSession(stubSchwabPage(["", "", ""]));
  assert.equal(blank.loggedIn, false);
});

test("isFinalLoggedInUrl：登录页/中转域/非 schwab 域都不算到达客户主站", { skip: loginSkip }, () => {
  const f = schwabLogin.isFinalLoggedInUrl;
  assert.equal(f("https://client.schwab.com/Areas/Access/Login?lang=zh-cn"), false);
  assert.equal(f("https://client.schwab.com/app/accounts/summary"), true);
  assert.equal(f("https://www.schwab.com/"), true);
  assert.equal(f("https://sws-gateway-nr.schwab.com/authorize"), false);
  assert.equal(f("https://example.com/app/accounts/summary"), false);
});

// ============================ 未匹配查询默认口径：代码与文档一致 ============================

/**
 * unmatched.js 的默认口径（只看主力账户 + 单一算法判定）是用户能直接感知的行为，
 * 改代码没改文档就会让按文档口径的回答出错，这里做静态比对兜底。
 */
test("unmatched.js 默认账户/算法口径与 README、SKILL.md 说明一致", () => {
  const root = path.join(import.meta.dirname, "..");
  const src = fs.readFileSync(path.join(root, "scripts", "unmatched.js"), "utf8");
  const account = /const DEFAULT_ACCOUNT = "([^"]+)"/.exec(src)?.[1];
  const strategy = /const DEFAULT_STRATEGY = "([^"]+)"/.exec(src)?.[1];
  assert.ok(account && strategy, `unmatched.js 默认常量解析失败: account=${account} strategy=${strategy}`);
  assert.ok(["lifo", "fifo", "psf"].includes(strategy), `默认算法口径非法: ${strategy}`);

  // 默认值必须真的进入 opts，否则常量只是注释
  assert.match(src, /account: DEFAULT_ACCOUNT/, "opts.account 未使用 DEFAULT_ACCOUNT");
  assert.match(src, /strategy: DEFAULT_STRATEGY/, "opts.strategy 未使用 DEFAULT_STRATEGY");

  for (const file of ["README.md", "SKILL.md"]) {
    const doc = fs.readFileSync(path.join(root, file), "utf8");
    assert.ok(doc.includes(account), `${file} 未写明默认账户 ${account}`);
    assert.ok(new RegExp(`默认 \`?${strategy}\`?`).test(doc), `${file} 未写明默认算法口径 ${strategy}`);
    assert.ok(doc.includes("--account all"), `${file} 未写明 --account all 可查全部账户`);
  }
});
