/**
 * opencli stock xueqiu-ai —— 雪球思考（ai.xueqiu.com）对话
 *
 * 流程：
 *   1. 打开 ai.xueqiu.com/chat，用欢迎接口确认浏览器里已有雪球登录态；
 *   2. 在页面内 fetch 对话接口（同源、credentials: include），这样 Cookie
 *      与站点请求头都由浏览器会话自带，插件不读、不落任何 token；
 *   3. 接口返回 SSE：assistant 的 content 是「增量」而不是累计值，按到达顺序
 *      拼接；stepId=0 / isThinking=true 是检索进度，不算回答正文；
 *   4. 输出回答、引用（[^n] 对应 references[n-1]）、推荐追问与会话 id。
 *
 * 两种请求：
 *   - 新会话：POST /seekball/api/v1/conversations/new
 *   - 续聊：  POST /seekball/api/v1/conversations/{conversationId}/responses
 *     （这个路径是看 aiSeekBall_pc 前端 bundle 里 Rt(conversationId) 构造出来的，
 *     实测可用；conversationId 用上一条命令输出里的 conversationId）
 *     续聊必须带 parentMessageId＝会话里最后一条 assistant 消息的 id，否则服务端
 *     会把追问挂成孤立节点，模型看不到上文（表现为「接着问」答非所问）。
 *
 * 说明：
 *   - 这是写操作：每次调用都会在用户账号下产生一条对话记录。
 *   - 接口在浏览器内发起，因此必须登录 ai.xueqiu.com（与 www.xueqiu.com 共用
 *     .xueqiu.com 登录 Cookie）；未登录时提示先跑 opencli stock login-xueqiu。
 *   - 等待回答默认 180s，可用 --timeout 放宽；SSE 在页面内一次性读完再解析，
 *     页面 eval 的默认 deadline 是 120s，所以 timeout 会同时下发给浏览器。
 */
import { cli, Strategy } from "@jackwener/opencli/registry";
import { ArgumentError, AuthRequiredError, CommandExecutionError } from "@jackwener/opencli/errors";
import { log } from "@jackwener/opencli/logger";

// ============================ 常量 ============================

const SITE = "stock";
const HOST = "ai.xueqiu.com";
const CHAT_URL = `https://${HOST}/chat`;
const API_BASE = `https://${HOST}/seekball/api/v1`;

const DEFAULT_TIMEOUT_SEC = 180;
const MIN_TIMEOUT_SEC = 10;
const MAX_TIMEOUT_SEC = 600;
const PREFLIGHT_TIMEOUT_MS = 15_000;
const MAX_MESSAGE_CHARS = 4000;
const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{6,80}$/;

const LOGIN_HINT = "先运行 opencli stock login-xueqiu（或手动在浏览器登录 www.xueqiu.com），再重试";

// ============================ 页面请求 ============================

/**
 * 在页面里 GET 一个 JSON 接口。用于登录态确认与会话详情。
 * 失败不抛错，把 status/snippet 交给调用方分类，避免把网络故障误判成登录失效。
 */
async function pageGetJson(page, url, timeoutMs = PREFLIGHT_TIMEOUT_MS) {
  return page.evaluate(`
    (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort('timeout'), ${Number(timeoutMs)});
      try {
        const response = await fetch(${JSON.stringify(url)}, {
          credentials: 'include',
          headers: { 'Accept': 'application/json, text/plain, */*' },
          signal: controller.signal,
        });
        const text = await response.text();
        let json = null;
        try { json = JSON.parse(text); } catch {}
        return {
          status: response.status,
          contentType: response.headers.get('content-type') || '',
          json,
          snippet: text.slice(0, 1200),
        };
      } catch (error) {
        return {
          status: 0,
          contentType: '',
          json: null,
          snippet: String(error && error.message || error),
        };
      } finally {
        clearTimeout(timer);
      }
    })()
  `);
}

function looksLikeAuthWall(failure) {
  const snippet = String(failure?.snippet || failure?.textSnippet || '');
  if (/请登录|登录失效|未登录|unauthorized|forbidden|login required|not logged in/i.test(snippet)) return true;
  const isHtml = /text\/html/i.test(String(failure?.contentType || '')) || /^\s*<(!doctype|html)/i.test(snippet);
  return isHtml && /登录|login|验证|captcha|challenge/i.test(snippet);
}

function throwAuthRequired(detail) {
  throw new AuthRequiredError(
    HOST,
    `雪球思考需要登录态${detail ? `（${detail}）` : ''}`,
    LOGIN_HINT,
  );
}

/**
 * 用 welcome 接口确认登录态。它是页面首屏本来就会调的接口，比直接 POST
 * 更早暴露「Cookie 过期 / 被风控」；接口异常时只告警，不阻断对话。
 */
async function ensureLoggedIn(page) {
  const welcome = await pageGetJson(page, `${API_BASE}/conversations/welcome`);
  if (welcome.status === 401 || welcome.status === 403 || looksLikeAuthWall(welcome)) {
    throwAuthRequired(`welcome HTTP ${welcome.status || 'network'}`);
  }
  const data = welcome.json?.data;
  if (welcome.status === 200 && welcome.json && !data?.userId) {
    throwAuthRequired('welcome 接口没有返回 userId');
  }
  if (data?.isBlocked) {
    throw new CommandExecutionError(
      `雪球思考账号被限制：${String(data.blockedMessage || '账号状态异常')}`,
      '不要连续重跑；先到雪球确认账号状态',
    );
  }
  if (!welcome.json) {
    log.warn(`雪球思考 welcome 接口返回非 JSON（HTTP ${welcome.status || 'network'}），继续尝试发消息`);
  }
  return data || null;
}

/** 续聊前校验 conversationId 并取标题；404 说明 id 写错了，直接给参数错误。 */
async function getConversationDetail(page, conversationId) {
  const detail = await pageGetJson(page, `${API_BASE}/conversations/${encodeURIComponent(conversationId)}`);
  if (detail.status === 404) {
    throw new ArgumentError(`会话不存在：${conversationId}`, '检查 --conversation 是否来自上一条 xueqiu-ai 输出的 conversationId');
  }
  if (detail.status === 401 || detail.status === 403 || looksLikeAuthWall(detail)) {
    throwAuthRequired(`会话详情 HTTP ${detail.status || 'network'}`);
  }
  if (!detail.json?.data) {
    log.warn(`读取会话详情失败（HTTP ${detail.status || 'network'}），继续发送消息`);
    return {};
  }
  return detail.json.data;
}

/**
 * 续聊必须带 parentMessageId，服务端才会把新问题挂到当前对话末尾；
 * 不带的话每条追问都会变成孤立节点，模型看不到上文。
 * 前端口径：以最后一条 assistant 消息为锚点，取不到就退化到最后一条消息。
 */
async function getLastMessageId(page, conversationId) {
  const history = await pageGetJson(
    page,
    `${API_BASE}/conversations/${encodeURIComponent(conversationId)}/responses`,
  );
  if (history.status === 401 || history.status === 403 || looksLikeAuthWall(history)) {
    throwAuthRequired(`会话消息 HTTP ${history.status || 'network'}`);
  }
  const messages = Array.isArray(history.json?.data) ? history.json.data : [];
  if (messages.length === 0) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i];
    if (item && item.role === 'assistant' && typeof item.id === 'string' && item.id) return item.id;
  }
  const last = messages[messages.length - 1];
  return last && typeof last.id === 'string' ? last.id : '';
}

/**
 * 发消息并读完 SSE。返回页面侧解析好的结构化结果，避免把几十 KB 的原始流
 * 通过 Browser Bridge 搬回 Node。
 */
async function fetchAnswer(page, endpoint, body, timeoutSec) {
  return page.evaluate(`
    (async () => {
      const startedAt = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort('timeout'), ${Number(timeoutSec)} * 1000);
      let response = null;
      let text = '';
      try {
        response = await fetch(${JSON.stringify(endpoint)}, {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Accept': 'text/event-stream',
            'Content-Type': 'application/json',
          },
          body: ${JSON.stringify(JSON.stringify(body))},
          signal: controller.signal,
        });
        text = await response.text();
      } catch (error) {
        return {
          ok: false,
          aborted: controller.signal.aborted,
          status: response ? response.status : 0,
          contentType: response ? (response.headers.get('content-type') || '') : '',
          networkError: String(error && error.message || error),
          textSnippet: text.slice(0, 2000),
          elapsedMs: Date.now() - startedAt,
        };
      } finally {
        clearTimeout(timer);
      }

      const contentType = response.headers.get('content-type') || '';
      if (!response.ok || !contentType.includes('text/event-stream')) {
        let json = null;
        try { json = JSON.parse(text); } catch {}
        return {
          ok: false,
          aborted: false,
          status: response.status,
          contentType,
          networkError: '',
          streamError: json ? (json.error || null) : null,
          textSnippet: text.slice(0, 2000),
          elapsedMs: Date.now() - startedAt,
        };
      }

      let conversation = null;
      let conversationIdFromMessage = '';
      let answer = '';
      let progress = '';
      let meta = null;
      let references = [];
      let messageId = '';
      let sawComplete = false;
      let streamError = null;
      let eventCount = 0;

      for (const block of text.split(/\\r?\\n\\r?\\n/)) {
        if (!block.trim()) continue;
        let eventName = 'message';
        const dataLines = [];
        for (const line of block.split(/\\r?\\n/)) {
          if (line.startsWith(':')) continue;
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
        }
        if (dataLines.length === 0) continue;
        const raw = dataLines.join('\\n');

        if (eventName === 'complete') {
          sawComplete = true;
          continue;
        }
        if (eventName === 'error') {
          try { streamError = JSON.parse(raw).error || JSON.parse(raw); }
          catch { streamError = { message: raw }; }
          continue;
        }

        let payload = null;
        try { payload = JSON.parse(raw); } catch { continue; }
        if (payload.conversation) conversation = payload.conversation;
        if (payload.error) streamError = payload.error;

        const message = payload.message;
        if (!message || message.role !== 'assistant') continue;
        eventCount += 1;
        if (message.messageId) messageId = message.messageId;
        if (message.userMessage && message.userMessage.conversationId) {
          conversationIdFromMessage = message.userMessage.conversationId;
        }
        if (Array.isArray(message.webSearchResults) && message.webSearchResults.length > 0) {
          references = message.webSearchResults;
        }
        if (message.metaInfo && Object.keys(message.metaInfo).length > 0) {
          meta = Object.assign({}, meta || {}, message.metaInfo);
        }
        if (typeof message.content !== 'string' || message.content === '') continue;
        if (message.stepId === 0 || message.isThinking === true) progress += message.content;
        else answer += message.content;
      }

      return {
        ok: true,
        aborted: false,
        status: response.status,
        contentType,
        conversation,
        conversationIdFromMessage,
        answer,
        progress,
        meta,
        references,
        messageId,
        sawComplete,
        streamError,
        eventCount,
        elapsedMs: Date.now() - startedAt,
      };
    })()
  `);
}

// ============================ 结果整理 ============================

function normalizeReferences(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item, index) => {
      const record = item && typeof item === "object" ? item : {};
      return {
        // [^n] 直接对应 references[n-1]，所以这里保留下标且不重排、不去重
        index: index + 1,
        title: String(record.title ?? ""),
        url: String(record.url ?? ""),
        snippet: String(record.snippet ?? ""),
        author: String(record.author ?? ""),
        date: String(record.date ?? ""),
        site: String(record.site ?? ""),
        provider: String(record.provider ?? ""),
        riskLevel: String(record.riskLevel ?? record.metadata?.risk_level ?? ""),
      };
    })
    .filter(item => item.url || item.title || item.snippet);
}

function normalizeFollowUps(meta) {
  const raw = Array.isArray(meta?.followUpQuestions) ? meta.followUpQuestions : [];
  return raw
    .map(item => (typeof item === "string" ? item : String(item?.query ?? "")))
    .map(item => item.trim())
    .filter(Boolean);
}

function normalizeUsage(meta) {
  const usages = Array.isArray(meta?.completionUsages) ? meta.completionUsages : [];
  if (usages.length === 0) return null;
  const last = usages[usages.length - 1];
  return {
    promptTokens: Number(last?.promptTokens ?? 0),
    completionTokens: Number(last?.completionTokens ?? 0),
    totalTokens: Number(last?.totalTokens ?? 0),
  };
}

function raiseForStreamError(error) {
  const message = String(error?.message || error?.msg || error?.error || error || "未知错误");
  const code = String(error?.code ?? "");
  if (code === "401" || code === "403" || /登录|unauthorized|forbidden/i.test(message)) {
    throwAuthRequired(`接口错误 ${code || ''} ${message}`.trim());
  }
  if (code === "429" || /429|频繁|限流|额度|次数|稍后再试/.test(message)) {
    throw new CommandExecutionError(
      `雪球思考限流或额度不足：${message}`,
      '不要连续重跑；稍后再试，或减少检索类问题',
    );
  }
  throw new CommandExecutionError(`雪球思考返回错误：${message}`);
}

function raiseForHttpFailure(failure) {
  const status = Number(failure?.status) || 0;
  const snippet = String(failure?.textSnippet || "").trim();
  if (failure?.aborted) {
    throw new CommandExecutionError(
      "等待雪球思考回答超时",
      "用 --timeout 300 放宽等待时间后重试",
    );
  }
  if (status === 401 || status === 403 || looksLikeAuthWall(failure)) {
    throwAuthRequired(`HTTP ${status || 'network'}`);
  }
  if (status === 429 || /429|频繁|限流|额度|稍后再试/.test(snippet)) {
    throw new CommandExecutionError(
      `雪球思考限流或额度不足（HTTP ${status || 'network'}）`,
      '不要连续重跑；稍后再试',
    );
  }
  if (failure?.networkError) {
    throw new CommandExecutionError(
      `雪球思考请求失败（网络/超时）：${failure.networkError}`,
      '检查 ai.xueqiu.com 是否可访问，登录态是否仍在',
    );
  }
  throw new CommandExecutionError(
    `雪球思考请求失败（HTTP ${status || 'network'}）${snippet ? `：${snippet.slice(0, 300)}` : ''}`,
  );
}

// ============================ 命令 ============================

cli({
  site: SITE,
  name: "xueqiu-ai",
  access: "write",
  description:
    "与雪球思考（ai.xueqiu.com）对话：复用浏览器登录态在页面内发起 SSE 请求，返回回答、引用与会话 id（用 --conversation 可继续追问）",
  example:
    "opencli stock xueqiu-ai '药明生物最新讨论'                                  # 新建会话\n" +
    "opencli stock xueqiu-ai '那大股东减持怎么看' --conversation <conversationId>\n" +
    "opencli stock xueqiu-ai '英伟达最新财报' --web-search                       # 同时开全网搜索\n" +
    "opencli stock xueqiu-ai '分析下宁德时代' --timeout 300",
  domain: HOST,
  strategy: Strategy.COOKIE,
  browser: true,
  // 先 goto 到 ai.xueqiu.com/chat，再在同一源内 fetch；跨源会被 CORS 拦。
  navigateBefore: false,
  args: [
    { name: "message", positional: true, required: true, help: "要问雪球思考的问题" },
    {
      name: "conversation",
      type: "string",
      default: "",
      help: "继续已有会话的 conversationId（上一条输出里的 conversationId）；省略则新建会话",
    },
    { name: "preset", type: "string", default: "think", help: "agentPreset，默认 think" },
    { name: "web-search", type: "bool", default: false, help: "是否启用全网搜索（toolOverrides.webSearch）" },
    { name: "xq-search", type: "bool", default: true, help: "是否启用雪球社区搜索（toolOverrides.xqSearch，默认 true）" },
    {
      name: "timeout",
      type: "int",
      default: DEFAULT_TIMEOUT_SEC,
      help: `等待回答的秒数（${MIN_TIMEOUT_SEC}-${MAX_TIMEOUT_SEC}，默认 ${DEFAULT_TIMEOUT_SEC}）`,
    },
  ],
  columns: [
    "conversationId",
    "title",
    "intent",
    "answer",
    "references",
    "followUpQuestions",
    "usage",
    "elapsedMs",
  ],
  func: async (page, kwargs) => {
    const message = String(kwargs.message ?? "").trim();
    if (!message) throw new ArgumentError("message 不能为空");
    if (message.length > MAX_MESSAGE_CHARS) {
      throw new ArgumentError(`message 过长（${message.length} 字），最多 ${MAX_MESSAGE_CHARS} 字`);
    }

    const conversationId = String(kwargs.conversation ?? "").trim();
    if (conversationId && !CONVERSATION_ID_RE.test(conversationId)) {
      throw new ArgumentError(`conversation 不是有效的会话 id：${conversationId}`);
    }

    const timeoutSec = Number(kwargs.timeout);
    if (!Number.isInteger(timeoutSec) || timeoutSec < MIN_TIMEOUT_SEC || timeoutSec > MAX_TIMEOUT_SEC) {
      throw new ArgumentError(`timeout 必须是 ${MIN_TIMEOUT_SEC}-${MAX_TIMEOUT_SEC} 的整数`);
    }

    const webSearch = Boolean(kwargs["web-search"]);
    const xqSearch = Boolean(kwargs["xq-search"]);
    const preset = String(kwargs.preset ?? "").trim() || "think";

    // 浏览器侧同源 fetch 依赖当前页面在 ai.xueqiu.com
    try {
      await page.goto(CHAT_URL, { waitUntil: "load" });
    } catch (error) {
      throw new CommandExecutionError(
        `打开雪球思考页面失败：${error?.message || error}`,
        "确认浏览器可用、ai.xueqiu.com 可访问后重试",
      );
    }

    await ensureLoggedIn(page);

    let title = "";
    let parentMessageId = "";
    if (conversationId) {
      const detail = await getConversationDetail(page, conversationId);
      title = String(detail.title ?? "");
      parentMessageId = await getLastMessageId(page, conversationId);
      if (!parentMessageId) {
        log.warn(`会话 ${conversationId} 还没有可续聊的消息，按新问题发送（可能缺少上文）`);
      }
    }

    const endpoint = conversationId
      ? `${API_BASE}/conversations/${encodeURIComponent(conversationId)}/responses`
      : `${API_BASE}/conversations/new`;
    const body = {
      message,
      sessionId: "",
      type: 1,
      agentPreset: preset,
      toolOverrides: { webSearch, xqSearch },
      source: 9,
      extend: {
        // 前端口径：新会话 source=user/continue_ask=false；续聊 follow_up/true
        source: conversationId ? "follow_up" : "user",
        continue_ask: Boolean(conversationId),
      },
    };
    if (parentMessageId) body.parentMessageId = parentMessageId;

    const result = await fetchAnswer(page, endpoint, body, timeoutSec);
    if (result?.streamError) raiseForStreamError(result.streamError);
    if (!result?.ok) raiseForHttpFailure(result);

    const answer = String(result.answer ?? "").trim();
    if (!answer) {
      throw new CommandExecutionError(
        `雪球思考没有返回回答（收到 ${Number(result.eventCount) || 0} 个消息事件，complete=${Boolean(result.sawComplete)}）`,
        '确认问题未被风控拦截；必要时加 --web-search 或稍后重试',
      );
    }
    if (!result.sawComplete) {
      log.warn("SSE 未收到 complete 事件，回答可能不完整");
    }

    const meta = result.meta && typeof result.meta === "object" ? result.meta : {};
    const finalConversationId = String(
      result.conversation?.id || result.conversationIdFromMessage || conversationId || "",
    );
    if (!title) title = String(result.conversation?.title ?? "");

    return {
      conversationId: finalConversationId,
      title,
      intent: String(meta.intent ?? ""),
      answer,
      references: normalizeReferences(result.references),
      followUpQuestions: normalizeFollowUps(meta),
      usage: normalizeUsage(meta),
      elapsedMs: Number(result.elapsedMs ?? 0),
    };
  },
});
