/**
 * 表结构单一来源（scripts 树）
 *
 * scripts 树内各脚本建表统一从这里取，避免各处内联 DDL 漂移。
 * 注意：opencli 插件 resources/stock/sync-common.js 是独立安装、自带 node_modules 的插件，
 * 不宜跨树 import 本模块（会把插件耦合到技能绝对路径、破坏其自包含 cp -r 安装），
 * 故插件保留自身一份 DDL，由 selftest.js 的「列名与 sync-common.js 一致」parity 测试守卫两侧同步。
 */

import { TABLE } from "./constants.js";

/** 交易记录表列顺序 = 插入列顺序 */
export const TRADE_COLUMNS = [
  "account_id", "account_name", "account_type", "code", "commission",
  "entry_cost", "entry_count", "entry_date", "entry_money", "entry_price",
  "entry_time", "entry_date_time", "fee_total", "history_id", "manual_id",
  "market_code", "name", "oid", "op", "op_name", "transfer_fee",
];

export const TRADE_RECORD_DDL = `CREATE TABLE IF NOT EXISTS ${TABLE.TRADE_RECORD} (
    account_id VARCHAR, account_name VARCHAR, account_type VARCHAR, code VARCHAR,
    commission DECIMAL(10,4), entry_cost DECIMAL(10,4), entry_count INTEGER,
    entry_date VARCHAR, entry_money DECIMAL(10,4), entry_price DECIMAL(10,4),
    entry_time VARCHAR, entry_date_time VARCHAR, fee_total DECIMAL(10,4),
    history_id VARCHAR PRIMARY KEY, manual_id VARCHAR, market_code VARCHAR,
    name VARCHAR, oid INTEGER, op VARCHAR, op_name VARCHAR, transfer_fee DECIMAL(10,4))`;

export const TRADE_MATCHED_DDL = `CREATE TABLE IF NOT EXISTS ${TABLE.TRADE_MATCHED}(
    account_id VARCHAR, account_name VARCHAR, trans_year VARCHAR, trans_month VARCHAR,
    code VARCHAR, "name" VARCHAR, sell_entry_price DECIMAL(10,4), buy_entry_price DECIMAL(10,4),
    sell_entry_count INTEGER, buy_entry_count INTEGER, sell_entry_money DECIMAL(10,4),
    buy_entry_money DECIMAL(10,4), sell_transfer_fee DECIMAL(10,4), buy_transfer_fee DECIMAL(10,4),
    profit DECIMAL(12,4), sell_time TIMESTAMP, buy_time TIMESTAMP,
    sell_history_id VARCHAR, buy_history_id VARCHAR, match_type VARCHAR,
    PRIMARY KEY(sell_history_id, buy_history_id, match_type))`;

export const TRADE_INDEX_DDL = [
  `CREATE INDEX IF NOT EXISTS idx_trade_op_date ON ${TABLE.TRADE_RECORD}(op, entry_date)`,
  `CREATE INDEX IF NOT EXISTS idx_trade_code ON ${TABLE.TRADE_RECORD}(code)`,
  `CREATE INDEX IF NOT EXISTS idx_trade_date_time ON ${TABLE.TRADE_RECORD}(entry_date_time)`,
];

export const MATCHED_INDEX_DDL = [
  `CREATE INDEX IF NOT EXISTS idx_matched_sell_history ON ${TABLE.TRADE_MATCHED}(sell_history_id)`,
  `CREATE INDEX IF NOT EXISTS idx_matched_buy_history ON ${TABLE.TRADE_MATCHED}(buy_history_id)`,
  `CREATE INDEX IF NOT EXISTS idx_matched_sell_time ON ${TABLE.TRADE_MATCHED}(sell_time)`,
  `CREATE INDEX IF NOT EXISTS idx_matched_code ON ${TABLE.TRADE_MATCHED}(code)`,
];

/** 建表 + 建索引（幂等），与 opencli stock init-db 等价（不含字典表） */
export async function ensureSchema(db) {
  await db.run(TRADE_RECORD_DDL);
  await db.run(TRADE_MATCHED_DDL);
  for (const sql of [...TRADE_INDEX_DDL, ...MATCHED_INDEX_DDL]) await db.run(sql);
}

// ============================ MCP 暂存表 ============================
// caishen-mcp 的 queryMoneyHistory 是有损投影：只有 opName（无 op 码）、只有 entryDate
// （日粒度，无 entry_time）、无 market_code/oid。无法复现 t_trade_record 的 history_id，
// 故独立成表、原样保留 MCP 字段（含 raw_json），不参与配对/收益。由 sync-tzzb-mcp.js 写入。

/** MCP 暂存表列顺序 = 插入列顺序 */
export const MCP_COLUMNS = [
  "row_id", "account_id", "account_name", "account_group", "account_type",
  "code", "name", "op_name", "entry_date", "entry_price", "entry_count",
  "entry_cost", "entry_money", "commission", "commission_rate",
  "transfer_fee", "transfer_fee_rate", "fee_total", "valid", "remark",
  "future", "account_last_sync", "synced_at", "raw_json",
];

export const TRADE_RECORD_MCP_DDL = `CREATE TABLE IF NOT EXISTS ${TABLE.TRADE_RECORD_MCP} (
    row_id VARCHAR PRIMARY KEY,
    account_id VARCHAR, account_name VARCHAR, account_group VARCHAR, account_type VARCHAR,
    code VARCHAR, "name" VARCHAR, op_name VARCHAR, entry_date VARCHAR,
    entry_price DECIMAL(18,4), entry_count BIGINT, entry_cost DECIMAL(18,4),
    entry_money DECIMAL(18,4), commission DECIMAL(18,4), commission_rate VARCHAR,
    transfer_fee DECIMAL(18,4), transfer_fee_rate VARCHAR, fee_total DECIMAL(18,4),
    valid VARCHAR, remark VARCHAR, future VARCHAR,
    account_last_sync VARCHAR, synced_at TIMESTAMP, raw_json VARCHAR)`;

export const MCP_INDEX_DDL = [
  `CREATE INDEX IF NOT EXISTS idx_mcp_account_date ON ${TABLE.TRADE_RECORD_MCP}(account_id, entry_date)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_code ON ${TABLE.TRADE_RECORD_MCP}(code)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_entry_date ON ${TABLE.TRADE_RECORD_MCP}(entry_date)`,
];

/** 只建 MCP 暂存表（幂等）；不触碰 t_trade_record / t_trade_matched_record */
export async function ensureMcpSchema(db) {
  await db.run(TRADE_RECORD_MCP_DDL);
  for (const sql of MCP_INDEX_DDL) await db.run(sql);
}
