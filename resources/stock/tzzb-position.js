/**
 * opencli stock tzzb-position —— 查询同花顺投资决策持仓列表（只读）。
 * 复用 opencli stock login-tzzb 的浏览器登录态，在 tzzb 同源页内调用持仓接口，
 * 不写库、不改账户数据；默认合并所有资金账户，也可按账户名或证券代码筛选。
 */
import { cli, Strategy } from "@jackwener/opencli/registry";
import { ArgumentError } from "@jackwener/opencli/errors";
import { log } from "@jackwener/opencli/logger";
import { SITE, PAGE_URL, API_PATH, apiPost, getSessionUserId, fetchAccounts } from "./tzzb-api.js";
import { mdCell, requestedFormat } from "./md.js";

// ============================ 纯函数（供 selftest） ============================

const num = (value) => {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : null;
};
const int = (value) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : null;
};
/** 接口给的是小数比例（0.0371），表格里按百分比显示（3.71） */
const pct = (value) => {
  const n = parseFloat(value);
  return Number.isFinite(n) ? Math.round(n * 10000) / 100 : null;
};
/** 金额保留 2 位，仅用于日志展示（行数据保留接口原值） */
const money2 = (value) => {
  const n = parseFloat(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};

/** 接口一行持仓 -> 表格行（字段名即列名） */
export function mapPosition(item, accountLabel) {
  return {
    account: accountLabel,
    code: item.code,
    name: item.name,
    count: int(item.count),
    costPrice: num(item.cost),
    price: num(item.price),
    marketValue: num(item.value),
    positionRate: pct(item.position_rate),
    todayPnl: num(item.pre_profit),
    todayRate: pct(item.pre_rate),
    holdPnl: num(item.hold_profit),
    holdRate: pct(item.hold_rate),
    holdDays: int(item.hold_days),
  };
}

/**
 * 账户名筛选：先精确匹配 manualname/brokername，再退化为包含匹配。
 * 找不到时抛 ArgumentError 并列出可选账户，避免静默返回空表。
 */
export function resolveAccounts(accounts, keyword) {
  if (!keyword) return accounts;
  const k = String(keyword).trim();
  const exact = accounts.filter((a) => a.manualname === k || a.brokername === k);
  if (exact.length > 0) return exact;
  const fuzzy = accounts.filter((a) => [a.manualname, a.brokername].some((v) => String(v || "").includes(k)));
  if (fuzzy.length > 0) return fuzzy;
  const names = accounts.map((a) => a.manualname || a.brokername || a.fund_key).join("、");
  throw new ArgumentError(`未找到账户 "${k}"；可选账户：${names || "无"}`);
}

/** 合并 / 拆分时的请求计划：[{ label, fundKeys }] */
export function buildQueries(accounts, split) {
  if (split) return accounts.map((a) => ({ label: a.manualname || a.brokername || a.fund_key, fundKeys: [a.fund_key] }));
  const label = accounts.length === 1 ? (accounts[0].manualname || accounts[0].brokername || accounts[0].fund_key) : "合并";
  return [{ label, fundKeys: accounts.map((a) => a.fund_key) }];
}

// ============================ 输出渲染 ============================

// 对齐文本表格（与 scripts/utils.js 的 renderTable 同一实现）：CJK 按 2 列宽计算，表头/数据按显示宽度补空格。
// 插件不能依赖本地 scripts/，所以这里复制一份（改 scripts/utils.js 的 renderTable 时记得对齐）。
const WIDE_CHAR = /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/;
export function displayWidth(s) {
  let w = 0;
  for (const ch of String(s)) w += WIDE_CHAR.test(ch) ? 2 : 1;
  return w;
}

/** 画表格（与 scripts/utils.js renderTable 同一实现） */
export function renderTable(headers, rows) {
  const cell = (v) => (v === null || v === undefined ? "" : String(v));
  const widths = headers.map((h, i) =>
    Math.max(displayWidth(h), ...rows.map((r) => displayWidth(cell(r[i])))),
  );
  const rule = "─".repeat(widths.reduce((sum, w) => sum + w + 2, -2));
  const line = (cells) =>
    cells
      .map((c, i) => {
        const text = cell(c);
        const pad = i === cells.length - 1 ? 0 : widths[i] - displayWidth(text);
        return text + " ".repeat(Math.max(0, pad));
      })
      .join("  ");

  return [rule, line(headers), rule, ...rows.map(line), rule].join("\n");
}

const HEADERS = [
  "账户", "代码", "名称", "数量", "成本价", "现价", "市值",
  "仓位%", "当日盈亏", "当日收益率", "持仓盈亏", "收益率", "持有天数",
];
export { HEADERS };

// 排序字段白名单：英文键 + 中文表头都认（--sort 当日收益率 与 --sort todayRate 等价）
const SORT_FIELDS = [
  ["account", "账户"], ["code", "代码"], ["name", "名称"], ["count", "数量"],
  ["costPrice", "成本价"], ["price", "现价"], ["marketValue", "市值"],
  ["positionRate", "仓位%"], ["todayPnl", "当日盈亏"], ["todayRate", "当日收益率"],
  ["holdPnl", "持仓盈亏"], ["holdRate", "收益率"], ["holdDays", "持有天数"],
];

/** --sort 入参 -> 行字段名；未知字段抛 ArgumentError 并列出可选值 */
export function resolveSortKey(input) {
  const k = String(input ?? "").trim();
  if (!k) return "todayRate";
  const hit = SORT_FIELDS.find(([key, label]) => key === k || label === k);
  if (!hit) {
    throw new ArgumentError(
      `未知排序字段 "${k}"；可选：${SORT_FIELDS.map(([key, label]) => `${label}(${key})`).join("、")}`,
    );
  }
  return hit[0];
}

/** 字段中文名（标题里展示排序口径） */
export function sortLabel(key) {
  const hit = SORT_FIELDS.find(([k]) => k === key);
  return hit ? hit[1] : key;
}

/**
 * 按字段排序（默认按当日收益率升序）。缺数据的行（接口没给）永远排最后，
 * desc 只翻转有值的行，不会把 "-" 顶到最前面。
 */
export function sortRows(rows, key = "todayRate", desc = false) {
  const nullish = (v) => v === null || v === undefined;
  const compareValue = (va, vb) => (typeof va === "number" && typeof vb === "number"
    ? va - vb
    : String(va).localeCompare(String(vb), "zh-CN"));
  return [...rows].sort((a, b) => {
    const na = nullish(a[key]);
    const nb = nullish(b[key]);
    if (na && nb) return 0;
    if (na) return 1;
    if (nb) return -1;
    const c = compareValue(a[key], b[key]);
    return desc ? -c : c;
  });
}

const fmtMoney = (v) => (v === null || v === undefined
  ? "-"
  : v.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const fmtPrice = (v) => (v === null || v === undefined
  ? "-"
  : v.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 3 }));
const fmtPct = (v) => (v === null || v === undefined ? "-" : `${v.toFixed(2)}%`);
const fmtInt = (v) => (v === null || v === undefined ? "-" : String(v));
// 名称里可能有 | 或换行，会把 Markdown 表格拆坏（纯文本表格不受影响）；
// mdCell / requestedFormat 见 md.js，与登录、同步命令共用同一份实现。

/** 行数据 -> 展示单元格（按 HEADERS 顺序，已格式化但未补空格） */
export function formatCells(row) {
  return [
    row.account, row.code, row.name, fmtInt(row.count), fmtPrice(row.costPrice), fmtPrice(row.price),
    fmtMoney(row.marketValue), fmtPct(row.positionRate), fmtMoney(row.todayPnl), fmtPct(row.todayRate),
    fmtMoney(row.holdPnl), fmtPct(row.holdRate), fmtInt(row.holdDays),
  ].map((v) => (v === null || v === undefined || v === "" ? "-" : String(v)));
}

/** 行数据 -> Markdown 单元格（转义竖线/换行） */
export function toMarkdownCells(row) {
  return formatCells(row).map(mdCell);
}

/** Markdown 表格（`-f md` 或需要贴进聊天时用） */
export function renderMarkdown(title, rows) {
  const lines = [];
  if (title) lines.push(title, "");
  lines.push(`| ${HEADERS.join(" | ")} |`);
  lines.push(`| ${HEADERS.map(() => "---").join(" | ")} |`);
  for (const row of rows) lines.push(`| ${toMarkdownCells(row).join(" | ")} |`);
  return lines.join("\n");
}

/** 对齐文本表格（默认输出；Markdown 表格走 -f md） */
export function renderPlainTable(rows) {
  return renderTable(HEADERS, rows.map(formatCells));
}

/** 账户汇总行：总资产 / 持仓市值 / 可用资金 / 总仓位 / 持仓只数 */
export function summaryLine(s, bold = false) {
  const label = bold ? `**${s.label}**` : s.label;
  return `${label}：总资产 ${fmtMoney(s.totalAsset)} · 持仓市值 ${fmtMoney(s.totalValue)}`
    + ` · 可用资金 ${fmtMoney(s.moneyRemain)}`
    + (s.positionRate === null || s.positionRate === undefined ? "" : ` · 仓位 ${fmtPct(s.positionRate)}`)
    + ` · 持仓 ${s.count} 只`;
}

// ============================ 命令 ============================

/**
 * 框架默认 `-f json`，但人看的默认输出是我们自己画的表：
 * 表格模式返回 null 让框架别追加 JSON 信封；用户显式 `-f json`/`--json` 时仍返回结构化行，
 * `-f md` 出 Markdown，其余显式格式（table/yaml/csv…）交回框架渲染。
 * 格式探测函数 requestedFormat 已抽到 md.js，与登录/同步命令共用。
 */

cli({
  site: "stock",
  name: "tzzb-position",
  access: "read",
  description: "查询同花顺投资决策持仓列表（只读；默认按当日收益率升序、输出对齐的纯文本表格）",
  example:
    "opencli stock tzzb-position                        # 合并所有账户，按当日收益率升序\nopencli stock tzzb-position --sort holdRate --desc  # 按持仓收益率降序\nopencli stock tzzb-position --account 国泰-冯       # 只看某个账户\nopencli stock tzzb-position --split                 # 按账户拆分展开\nopencli stock tzzb-position -f md                   # Markdown 表格\nopencli stock tzzb-position --json                  # 结构化 JSON（给程序用）",
  domain: SITE,
  strategy: Strategy.COOKIE,
  browser: true,
  // 与 login-tzzb / sync-tzzb 共用 site:stock 的持久标签页，直接复用登录态；
  // read 不拿写租约，不会阻塞同步命令。
  siteSession: "persistent",
  navigateBefore: PAGE_URL,
  args: [
    { name: "account", type: "string", help: "账户名（manualname/brokername，支持包含匹配），默认合并全部账户" },
    { name: "split", type: "bool", default: false, help: "按账户拆分展开（每个账户单独请求，行内带账户名）" },
    { name: "code", type: "string", help: "只看指定证券代码（精确匹配）" },
    { name: "sort", type: "string", default: "todayRate", help: "排序字段（英文键或中文表头，如 todayRate/当日收益率、holdRate/收益率），默认 todayRate" },
    { name: "desc", type: "bool", default: false, help: "降序（默认升序；缺数据的行始终排在最后）" },
    { name: "json", type: "bool", default: false, help: "输出结构化 JSON（默认输出对齐的纯文本表格）" },
    // 表格已经自己写到 stdout；这个开关让框架跳过 JSON 信封，否则会追加一行 {"ok":true,...}
    { name: "stdout", type: "bool", default: true, help: "内部参数：结果已直接写入 stdout（默认 true，勿改）" },
  ],
  columns: [
    "account", "code", "name", "count", "costPrice", "price", "marketValue",
    "positionRate", "todayPnl", "todayRate", "holdPnl", "holdRate", "holdDays",
  ],
  func: async (page, kwargs) => {
    // 先校验排序参数再碰浏览器：字段写错不该白开一次浏览器
    const sortKey = resolveSortKey(kwargs.sort);
    const desc = Boolean(kwargs.desc);

    const userId = await getSessionUserId(page);
    const accounts = await fetchAccounts(page, userId);
    if (accounts.length === 0) {
      throw new ArgumentError("接口未返回任何资金账户，请确认浏览器登录的账号");
    }

    const targets = resolveAccounts(accounts, kwargs.account);
    const queries = buildQueries(targets, Boolean(kwargs.split));
    const codeFilter = String(kwargs.code || "").trim();

    const rows = [];
    const summaries = [];
    for (const { label, fundKeys } of queries) {
      // 多账户合并时 is_merge=1 由服务端按证券汇总（成本为加权均价）；
      // 单账户 / 拆分查询用 0，保持该账户自己的成本与持仓明细。
      const data = await apiPost(page, API_PATH.STOCK_POSITION, {
        fund_key: fundKeys.join(","),
        rzrq_fund_key: "",
        manual_id: "",
        is_merge: fundKeys.length > 1 ? "1" : "0",
      }, userId);

      const list = Array.isArray(data.position) ? data.position : [];
      rows.push(...list
        .filter((p) => !codeFilter || String(p.code) === codeFilter)
        .map((p) => mapPosition(p, label)));
      summaries.push({
        label,
        totalAsset: money2(data.total_asset),
        totalValue: money2(data.total_value),
        moneyRemain: money2(data.money_remain),
        positionRate: pct(data.position_rate),
        count: list.length,
      });
      if (list.length === 0) log.warn(`  ${label}: 没有持仓（可能尚未上传持仓或账户为空）`);
    }

    const fmt = requestedFormat();
    const sorted = sortRows(rows, sortKey, desc);
    // 结构化 / 机器格式交回框架渲染（行数据是英文键）
    if (kwargs.json || fmt === "json" || (fmt && fmt !== "md")) {
      if (sorted.length === 0) log.warn(codeFilter ? `没有找到代码为 ${codeFilter} 的持仓` : "没有可展示的持仓");
      return sorted;
    }

    const scope = queries.length > 1
      ? "按账户拆分"
      : (queries[0].label === "合并" ? "合并全部资金账户" : queries[0].label);
    const title = `📊 同花顺持仓（${scope}）${codeFilter ? ` · 代码 ${codeFilter}` : ""}`
      + ` · 按${sortLabel(sortKey)}${desc ? "降序" : "升序"}`;
    if (fmt === "md") {
      console.log(renderMarkdown(title, sorted));
      if (sorted.length === 0) console.log("_无持仓记录_");
      console.log();
      for (const s of summaries) console.log(summaryLine(s, true));
    } else {
      console.log(title);
      console.log();
      console.log(renderPlainTable(sorted));
      if (sorted.length === 0) console.log("无持仓记录");
      console.log();
      for (const s of summaries) console.log(summaryLine(s));
    }
    return null; // stdout 已输出，配合 stdout=true 让框架不再追加 JSON 信封
  },
});

/** 纯函数导出，供 scripts/selftest.js 做字段映射/表格渲染回归（导入即注册命令，但不联网、不写库） */
export const tzzbPositionPure = {
  HEADERS,
  mapPosition, resolveAccounts, buildQueries,
  formatCells, toMarkdownCells, renderMarkdown, renderPlainTable, renderTable, displayWidth,
  summaryLine, requestedFormat, resolveSortKey, sortLabel, sortRows,
};
