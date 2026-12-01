/**
 * opencli stock 各命令共用的输出/Markdown 工具。
 *
 * 口径（与 tzzb-position 一致）：
 *   - 默认（不指定 -f）：命令自己往 stdout 打人类可读结果（这里是 Markdown），
 *     配合内部参数 `stdout: true` 让框架不要再追加 JSON 信封；
 *   - `--json` 或显式 `-f json|table|yaml|csv`：返回行数据，交回框架渲染；
 *   - `-f md|markdown`：走 Markdown 分支。
 * 聊天侧（cc-connect 的 /shell）只看 stdout+stderr，所以默认必须是可读文本。
 */

import { log } from "@jackwener/opencli/logger";

/**
 * 聊天卡片模式（可选开关，当前 cc-connect 别名未启用）：
 * 外部执行命令时置 STOCK_CHAT=1，并自行丢弃 stderr（`ℹ 同步范围`、逐账户分页/写入进度
 * 就不会进卡片），stdout 便只留真正要渲染的 Markdown：单行摘要让位给 stderr，
 * 表格标题也去掉，只留表体。不设该变量时行为与原来完全一致。
 */
export function chatMode() {
  const v = String(process.env.STOCK_CHAT || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

/** 一行式摘要：终端里照常打 stdout；聊天卡片模式下改走 stderr，不占卡片版面 */
export function printBanner(text) {
  if (chatMode()) log.status(text);
  else console.log(text);
}

/**
 * 读取用户显式指定的 `-f/--format`；未指定返回 null，由命令决定自己的默认输出。
 * @param {string[]} argv
 * @returns {string|null}
 */
export function requestedFormat(argv = process.argv.slice(2)) {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    let raw = null;
    if (token === "-f" || token === "--format") raw = argv[i + 1];
    else if (token.startsWith("--format=")) raw = token.slice("--format=".length);
    if (raw !== null && raw !== undefined) {
      const fmt = String(raw).toLowerCase();
      return fmt === "markdown" ? "md" : fmt === "yml" ? "yaml" : fmt;
    }
  }
  return null;
}

/** 该格式是否要交回框架渲染结构化行数据（而不是我们自己打 Markdown） */
export function wantsMachineOutput(kwargs, fmt = requestedFormat()) {
  return Boolean(kwargs && kwargs.json) || fmt === "json" || (!!fmt && fmt !== "md");
}

/** Markdown 单元格：转义竖线，换行压成空格（表格行不能被换行打断） */
export function mdCell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r\n?|\n/g, " ");
}

/** Markdown 表格：表头 + 分隔行 + 数据行 */
export function mdTable(headers, rows) {
  const line = (cells) => `| ${cells.map((c) => mdCell(c)).join(" | ")} |`;
  return [
    line(headers),
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => line(r)),
  ].join("\n");
}

/** 登录状态 -> 中文说明 */
export function loginStatusLabel(status) {
  return status === "already_logged_in"
    ? "已登录（复用浏览器会话，跳过登录流程）"
    : status === "logged_in"
      ? "登录成功"
      : String(status || "未知状态");
}

/** 凭据来源 -> 中文说明（值由各登录命令内部产生） */
export function credentialLabel(source) {
  return ({
    session: "浏览器会话",
    none: "无需凭据",
    cli: "命令行参数",
    config: "配置文件",
    "browser-saved": "浏览器已存凭据",
    "manual-wait": "人工填写",
  })[source] || String(source || "未知");
}

/**
 * 交易同步结果 -> Markdown（默认输出，给聊天看）。
 * 同花顺/嘉信两条 sync 命令的行结构一致：{ account, fundKey, written, pages, error }。
 * fundKey 与库路径不进默认表（`--json` 仍保留全字段）；error 为 "dry-run" 表示只解析未写库。
 * 聊天卡片模式（STOCK_CHAT=1）下命令传空标题：卡片顶部已有关联名，标题只会重复。
 */
export function syncTableMarkdown(rows, title = "") {
  const headers = ["账户", "写入条数", "页数", "状态"];
  const body = rows.map((r) => [
    r.account,
    r.error === "dry-run" ? "-" : r.written,
    r.pages,
    r.error === "dry-run" ? "⏭ dry-run，未写库" : r.error ? `❌ ${r.error}` : "✅",
  ]);
  const table = mdTable(headers, body);
  // 标题为空时不要留下两个空行，卡片直接从表格开始
  return title ? [title, "", table].join("\n") : table;
}

/** 命令内部参数：声明 stdout=true 后框架跳过渲染（func 返回 null 时也不会打 JSON 信封） */
export const STDOUT_ARG = {
  name: "stdout",
  type: "bool",
  default: true,
  help: "内部参数：结果已直接写入 stdout（默认 true，勿改）",
};

/** 错误 -> 一行 Markdown（与成功路径同款：emoji + 加粗标签 + `·` 分隔细节） */
export function errorMarkdown(err, label) {
  const squash = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const bits = [`❌ **${label}**：${squash(err && err.message) || "未知错误"}`];
  const code = squash(err && err.code);
  if (code && code !== "Error") bits.push(`code ${code}`);
  const hint = squash(err && err.hint);
  if (hint) bits.push(`提示：${hint}`);
  return bits.join(" · ");
}

/**
 * 失败输出的口径分流（放在各命令 func 的外层 catch 里）：
 *   - `--json` / 显式 `-f json|table|yaml|csv`：原样抛出，交回框架输出 JSON 信封（机器可读不变）；
 *   - 默认（Markdown）：stdout 打一行 Markdown 错误，按原退出码置 `process.exitCode`
 *     （`&&` 链仍需非零），并返回 null 让框架跳过输出——func 返回 null 且 `stdout: true`
 *     时 commanderAdapter 不再往 stdout 追加任何内容。
 * 已知盲区：框架在 func 之前抛的错（site:stock 租约被占 SESSION_BUSY、整条命令 TIMEOUT、
 * 参数用法错、浏览器桥未连）不经过这里，仍是 JSON 信封。
 */
export function markdownFailure(err, label, machine = false) {
  if (machine) throw err;
  console.log(errorMarkdown(err, label));
  process.exitCode = Number(err && err.exitCode) || 1;
  return null;
}

/**
 * 包一层各命令的 `func`：默认（Markdown）口径下失败打一行错误并保留非零退出码，
 * `--json` 等机器口径下原样抛出（框架继续输出 JSON 信封）。
 * 用法：`func: withMarkdownErrors("投资账本（同花顺）登录", async (page, kwargs) => { … })`
 */
export function withMarkdownErrors(label, fn) {
  return async (page, kwargs, debug) => {
    try {
      return await fn(page, kwargs, debug);
    } catch (err) {
      return markdownFailure(err, label, wantsMachineOutput(kwargs));
    }
  };
}

/** 统一的 `--json` 开关声明（默认输出 Markdown，结构化输出留给程序） */
export const JSON_ARG = (help) => ({
  name: "json",
  type: "bool",
  default: false,
  help: help || "输出结构化 JSON（默认输出 Markdown）",
});
