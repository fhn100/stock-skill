/**
 * opencli stock login-xueqiu —— 自动登录雪球（xueqiu.com）
 *
 * 登录分两步（与同花顺 login-tzzb 同构）：
 *   第 1 步 打开首页 → 登录弹窗切到「账号密码登录」→ 点击用户名输入框触发浏览器
 *           （Chrome/Edge）自动填充记住的用户名与密码 → 勾选「阅读并同意」→ 点击登录
 *           （也可用 --user/--pass 显式覆盖；--wait-manual 等待人工填充）。
 *   第 2 步 服务端下发极验（Geetest）滑块安全验证：
 *           读取背景 canvas 与完整图 canvas 做像素差分定位缺口，再用 CDP 原生鼠标
 *           事件把滑块按缓动 + 抖动轨迹拖到缺口位置；通过后页面自动继续登录。
 *
 * 说明：
 *   - 雪球登录弹窗的 class 名带 CSS Modules 哈希后缀（newLogin_xxx_2mV），改版即变，
 *     因此选择器全部走语义：input[name=username]、input[name=password]、
 *     文本「账号密码登录」、class 含 login__btn 的「登录」按钮。
 *   - 「阅读并同意」不是原生 checkbox，而是一个 <i class="... newLogin_nochecked_xxx">，
 *     点击后去掉 nochecked 类即视为已勾选。
 *   - 极验滑块是 canvas 实现（.geetest_canvas_bg / .geetest_canvas_slice /
 *     .geetest_canvas_fullbg），检测在页面内完成，不上传图片、不依赖外部打码服务。
 */
import { cli, Strategy } from "@jackwener/opencli/registry";
import { ArgumentError, AuthRequiredError, CommandExecutionError } from "@jackwener/opencli/errors";
import { log } from "@jackwener/opencli/logger";

// ============================ 常量 ============================

const SITE = "stock";
const LOGIN_HOST = "xueqiu.com";
const LOGIN_URL = `https://www.${LOGIN_HOST}/`;

// 页面选择器（已在真实页面实测；class 后缀每次发版都会变，只用稳定前缀/语义）
const SEL = {
  user: 'input[name="username"]',
  pass: 'input[name="password"]',
  loginModal: '[class*="newLogin_modal__login__main"]',
  submit: 'div[class*="login__btn"]',
  captchaRoot: ".geetest_holder",
  captchaBg: ".geetest_canvas_bg",
  captchaSlice: ".geetest_canvas_slice",
  captchaFullBg: ".geetest_canvas_fullbg",
  slider: ".geetest_slider",
  sliderButton: ".geetest_slider_button",
  sliderTip: ".geetest_slider_tip",
  resultTitle: ".geetest_result_title",
  resultContent: ".geetest_result_content",
  panelError: ".geetest_panel_error",
  panelSuccess: ".geetest_panel_success",
};

// 时间常量（毫秒；page.sleep 处换算为秒）
const LOGIN_PAGE_WAIT_MS = 25_000;      // 登录弹窗就绪
const POST_SUBMIT_WAIT_MS = 120_000;    // 点击登录后的状态机总窗口（风控+滑块+二次提交）
const CAPTCHA_IMAGE_WAIT_MS = 15_000;   // 滑块图片就绪
const CAPTCHA_RESULT_WAIT_MS = 15_000;  // 单次拖动后等待校验结果
const POLL_MS = 300;
const MAX_CAPTCHA_ROUNDS = 3;           // 服务端可能连续下发多轮验证

// 拖动参数
const DRAG_STEPS = 34;
const DRAG_DURATION_MIN_MS = 450;
const DRAG_DURATION_MAX_MS = 750;

// 密码错误 / 账号异常不会自愈，重试只会延长风控 —— 命中即终止。
const FATAL_ERROR_RE =
  /密码错误|密码不正确|账号或密码|帐号或密码|用户名不存在|账号不存在|帐号不存在|账号.*锁定|帐号.*锁定|账号.*冻结|尝试次数过多|操作过于频繁|禁止登录|存在异常/i;

// 账号密码 + 滑块已通过后，雪球仍可能要求改用短信/二维码登录（风控策略，非插件失败）。
const OTHER_METHOD_RE = /为了您的账号安全|请使用其他登录方式|改用其他登录方式|其他登录方式登录/i;

// ============================ 页面状态 ============================

async function liveUrl(page) {
  try {
    return String((await page.evaluate("location.href")) || "");
  } catch {
    return "";
  }
}

/** Chrome 对隐藏/遮挡窗口拒绝可信输入；尝试恢复窗口，仍不可见则明确失败 */
async function ensureVisible(page, where) {
  try {
    await page.cdp("Page.bringToFront");
  } catch {
    // 某些环境不支持，忽略
  }
  let vis = await page.evaluate("document.visibilityState").catch(() => "unknown");
  if (vis !== "visible") {
    try {
      const win = await page.cdp?.("Browser.getWindowForTarget");
      if (win?.windowId != null) {
        await page.cdp("Browser.setWindowBounds", {
          windowId: win.windowId,
          bounds: { windowState: "normal" },
        });
      }
      await page.sleep(0.5);
    } catch {
      // best-effort restore
    }
    vis = await page.evaluate("document.visibilityState").catch(() => "unknown");
  }
  if (vis !== "visible") {
    throw new CommandExecutionError(
      `浏览器页面不可见（${vis}，${where}）；Chrome 会拒绝隐藏窗口的可信输入。请保持 OpenCLI 浏览器窗口前台可见（命令默认前台运行）。`,
      "不要最小化/遮挡浏览器窗口，或加 --window foreground 重试",
    );
  }
}

/** 轮询直到 probe() 返回真值；超时返回 null */
async function waitUntil(page, timeoutMs, probe, intervalMs = POLL_MS) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const result = await probe();
      if (result) return result;
    } catch {
      // 页面导航/tear-down 期间 evaluate 可能失败，重试即可
    }
    if (Date.now() > deadline) return null;
    await page.sleep(intervalMs / 1000);
  }
}

async function readCookies(page) {
  try {
    return await page.getCookies({ url: `https://${LOGIN_HOST}` });
  } catch {
    return [];
  }
}

/**
 * 登录态判定：雪球匿名访问时 u === cookiesu（设备号），登录后 u 变成用户 ID。
 * 与 opencli 内置 xueqiu/auth.js 的判定口径一致。
 */
function parseLoginCookies(cookies) {
  const pick = (name) => String(cookies.find((c) => c.name === name)?.value || "");
  const token = pick("xq_a_token");
  const u = pick("u");
  const cookiesu = pick("cookiesu");
  return { token, u, cookiesu, loggedIn: Boolean(token && u && u !== cookiesu) };
}

async function readLoginState(page) {
  return parseLoginCookies(await readCookies(page));
}

async function isVisible(page, selector) {
  try {
    return Boolean(
      await page.evaluate(`(() => {
        const sel = ${JSON.stringify(selector)};
        return [...document.querySelectorAll(sel)].some((el) => {
          const r = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
        });
      })()`),
    );
  } catch {
    return false;
  }
}

/** 按可见文本找元素并返回几何；未找到返回 null */
async function findVisibleByText(page, text, tag = "a") {
  try {
    return await page.evaluate(`(() => {
      const target = ${JSON.stringify(text)};
      const els = [...document.querySelectorAll(${JSON.stringify(tag)})];
      for (const el of els) {
        if (String(el.textContent || '').replace(/\\s+/g, '') !== target.replace(/\\s+/g, '')) continue;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        if (r.width <= 0 || r.height <= 0 || s.display === 'none' || s.visibility === 'hidden') continue;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      }
      return null;
    })()`);
  } catch {
    return null;
  }
}

/** 登录弹窗结构快照：定位失败时输出，便于判断是改版还是被浮层拦截 */
async function probeLoginDom(page) {
  try {
    return await page.evaluate(`(() => {
      const info = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return { found: false };
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return {
          found: true,
          visible: r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden',
          cls: String(el.className || '').slice(0, 60),
        };
      };
      return {
        url: location.href,
        title: document.title,
        modal: info(${JSON.stringify(SEL.loginModal)}),
        user: info(${JSON.stringify(SEL.user)}),
        pass: info(${JSON.stringify(SEL.pass)}),
        captcha: info(${JSON.stringify(SEL.captchaRoot)}),
        tabs: [...document.querySelectorAll('a')].map((a) => String(a.textContent || '').trim()).filter((t) => t && t.length < 12).slice(0, 12),
      };
    })()`);
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
}

/** 浏览器自动填充「预览态」：DOM value 仍为空，但输入框已标 :autofill */
async function autofillPreview(page) {
  try {
    return Boolean(
      await page.evaluate(`(() => [${JSON.stringify(SEL.user)}, ${JSON.stringify(SEL.pass)}].some((s) => {
        const el = document.querySelector(s);
        return !!(el && (el.matches(':autofill') || el.matches(':-webkit-autofill')));
      }))()`),
    );
  } catch {
    return false;
  }
}

async function focusElement(page, selector) {
  try {
    await page.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (el) el.focus();
      return true;
    })()`);
  } catch {
    // ignore
  }
}

async function readValue(page, selector) {
  try {
    const v = await page.evaluate(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? String(el.value || '') : ''; })()`,
    );
    return String(v || "");
  } catch {
    return "";
  }
}

async function readCredentials(page) {
  return {
    user: await readValue(page, SEL.user),
    pass: await readValue(page, SEL.pass),
  };
}

/** 登录表单聚焦/填充快照 */
async function probeCredentialForm(page) {
  try {
    return await page.evaluate(`(() => {
      const pick = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return { found: false };
        return {
          found: true,
          valueLen: String(el.value || '').length,
          autofill: el.matches(':autofill') || el.matches(':-webkit-autofill'),
          disabled: !!el.disabled,
          readOnly: !!el.readOnly,
        };
      };
      return {
        url: location.href,
        hasFocus: document.hasFocus(),
        visibility: document.visibilityState,
        active: document.activeElement ? (document.activeElement.getAttribute('name') || document.activeElement.tagName) : '',
        user: pick(${JSON.stringify(SEL.user)}),
        pass: pick(${JSON.stringify(SEL.pass)}),
      };
    })()`);
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
}

/** 填值并回读校验；React 兼容的 native setter + input/change 事件 */
async function fillField(page, selector, text) {
  const expected = String(text);
  await page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('元素不存在: ' + ${JSON.stringify(selector)});
    el.focus();
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(expected)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  const actual = await readValue(page, selector);
  if (actual !== expected) {
    throw new CommandExecutionError(
      `表单填写失败（${selector}）: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`,
    );
  }
}

/**
 * 可见错误/风控快照。
 * 雪球登录弹窗的错误提示没有稳定 id，按「可见 + class 含 error/tip/toast/alert + 文案命中」
 * 兜底扫描；范围限定在登录弹窗内，避免把正文内容当成错误。
 */
const ERROR_SNAPSHOT_SCRIPT = `(() => {
  const root = document.querySelector(${JSON.stringify(SEL.loginModal)}) || document.body;
  const hits = [];
  for (const el of root.querySelectorAll('div,span,p,em,i')) {
    const cls = String(el.className || '');
    if (!/error|toast|alert|tip|warn/i.test(cls)) continue;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    if (r.width <= 0 || r.height <= 0 || s.display === 'none' || s.visibility === 'hidden') continue;
    const text = String(el.textContent || '').trim();
    if (!text || text.length > 60) continue;
    if (!/密码|账号|帐号|验证|频繁|失败|错误|异常|锁定|冻结|同意|协议/.test(text)) continue;
    hits.push(text);
  }
  // 嵌套元素会把同一句提示重复收进来：去掉被更长文案包含的短文案
  const uniq = [...new Set(hits)];
  return { texts: uniq.filter((t) => !uniq.some((o) => o !== t && o.length > t.length && o.includes(t))) };
})()`;

async function readErrorState(page) {
  try {
    return await page.evaluate(ERROR_SNAPSHOT_SCRIPT);
  } catch {
    return { texts: [] };
  }
}

async function isCaptchaOpen(page) {
  try {
    return Boolean(
      await page.evaluate(`(() => {
        const c = document.querySelector(${JSON.stringify(SEL.captchaRoot)});
        if (!c) return false;
        const r = c.getBoundingClientRect();
        const s = getComputedStyle(c);
        return r.width > 40 && r.height > 40 && s.display !== 'none' && s.visibility !== 'hidden';
      })()`),
    );
  } catch {
    return false;
  }
}

// ============================ 浏览器原语 ============================

async function clickPoint(page, pos) {
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: pos.x, y: pos.y });
  await page.sleep(0.08);
  await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: pos.x, y: pos.y, button: "left", clickCount: 1 });
  await page.sleep(0.06);
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: pos.x, y: pos.y, button: "left", clickCount: 1 });
}

/** 浏览器级原生鼠标点击（坐标来自元素几何），回退 JS click */
async function clickNative(page, selector) {
  try {
    const pos = await page.evaluate(`(() => {
      const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
      for (const el of els) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        const rr = el.getBoundingClientRect();
        return { x: rr.x + rr.width / 2, y: rr.y + rr.height / 2 };
      }
      return null;
    })()`);
    if (pos?.x != null) {
      await clickPoint(page, pos);
      return true;
    }
  } catch {
    // fall through to JS click
  }
  await page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('元素不存在: ' + ${JSON.stringify(selector)});
    el.click();
    return true;
  })()`);
  return false;
}

/**
 * 浏览器级原生按键。
 * 只传 key、不传 code/windowsVirtualKeyCode：自动填充下拉由浏览器进程处理，
 * 显式传错误的 nativeVirtualKeyCode 会让它忽略按键。
 */
async function pressKey(page, key) {
  await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key });
  await page.sleep(0.08);
  await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key });
}

// ============================ 第 1 步：凭据 ============================

/** 等登录弹窗出现（自动弹出或点「立即登录/注册」后弹出） */
async function waitLoginModal(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let clicked = false;
  while (Date.now() < deadline) {
    const tab = await findVisibleByText(page, "账号密码登录");
    if (tab) return tab;
    if (!clicked) {
      const entry = await findVisibleByText(page, "立即登录/注册");
      if (entry) {
        clicked = true;
        log.info("登录弹窗未出现，点击「立即登录/注册」…");
        try {
          await clickPoint(page, entry);
        } catch {
          await page
            .evaluate(`(() => {
              const a = [...document.querySelectorAll('a')].find((x) => String(x.textContent || '').includes('立即登录'));
              if (a) a.click();
              return true;
            })()`)
            .catch(() => {});
        }
      }
    }
    await page.sleep(0.4);
  }
  return null;
}

async function countRequests(page) {
  try {
    return Number(await page.evaluate("performance.getEntriesByType('resource').length")) || 0;
  } catch {
    return 0;
  }
}

/**
 * 凭据来源优先级：--user/--pass > 浏览器记住的凭据。
 * 账号密码面板出现后对用户名框做一次真实点击，浏览器会在 1~2 秒内自动填充；
 * 若只出现「预览」（:autofill 为真但 value 为空），按 ↓ 确认选中。
 */
async function ensureCredentials(page, { user, pass, manualWaitSec }) {
  if (user && pass) {
    log.info(`使用命令行凭据填写密码登录表单（用户：${user}）…`);
    await fillField(page, SEL.user, user);
    await fillField(page, SEL.pass, pass);
    return { credentialSource: "manual", detectedUser: user };
  }

  log.info("点击用户名输入框，等待浏览器自动填充（最多 20 秒）…");
  await clickNative(page, SEL.user);
  await focusElement(page, SEL.user);

  const autofillDeadline = Date.now() + 20_000;
  let lastNudgeAt = Date.now();
  let lastArrowAt = 0;
  let arrowTries = 0;
  let creds = await readCredentials(page);

  while (!(creds.user && creds.pass) && Date.now() < autofillDeadline) {
    await page.sleep(0.5);
    creds = await readCredentials(page);
    if (creds.user && creds.pass) break;

    const now = Date.now();
    // 预览态：按一次 ↓ 确认选中（间隔 ≥2.5s，避免连续方向键滚动下拉）
    if (now - lastArrowAt >= 2_500 && (await autofillPreview(page))) {
      lastArrowAt = now;
      arrowTries += 1;
      if (arrowTries <= 2) log.info(`检测到自动填充预览，按 ↓ 选择记住的账号（第 ${arrowTries} 次）…`);
      await focusElement(page, SEL.user);
      await page.sleep(0.25);
      await pressKey(page, "ArrowDown");
      continue;
    }
    // 轻推：每 5 秒补一次真实点击，重新给出自动填充时机
    if (now - lastNudgeAt >= 5_000) {
      lastNudgeAt = now;
      await clickNative(page, SEL.user);
      await focusElement(page, SEL.user);
    }
  }

  if (!(creds.user && creds.pass)) {
    const formState = await probeCredentialForm(page);
    log.info(`自动填充未生效，表单状态：${JSON.stringify(formState)}`);
  }

  // 密码管理器有时只填用户名或只填密码，补点另一个输入框
  if (!(creds.user && creds.pass) && (creds.user || creds.pass)) {
    await clickNative(page, creds.user ? SEL.pass : SEL.user);
    await focusElement(page, creds.user ? SEL.pass : SEL.user);
    await page.sleep(0.8);
    creds = await readCredentials(page);
  }

  if (creds.user && creds.pass) {
    log.success(`浏览器记住的凭据已填充：${creds.user}`);
    return { credentialSource: "browser-saved", detectedUser: creds.user };
  }

  if (manualWaitSec > 0) {
    log.warn(
      `未能自动触发浏览器自动填充。请在浏览器窗口的登录表单里手动输入用户名/密码，` +
        `插件将在 ${manualWaitSec} 秒内自动继续…`,
    );
    const filled = await waitUntil(page, manualWaitSec * 1000, async () => {
      const c = await readCredentials(page);
      return c.user && c.pass ? c : null;
    });
    if (filled) {
      log.success(`检测到表单已填充：${filled.user}`);
      return { credentialSource: "manual-wait", detectedUser: filled.user };
    }
    throw new CommandExecutionError(
      "等待人工填充超时（用户名/密码仍为空）",
      `请确认浏览器已保存 ${LOGIN_HOST} 的账号密码，或改用 --user/--pass 显式登录`,
    );
  }

  throw new AuthRequiredError(
    LOGIN_HOST,
    "未能获取雪球登录用户名/密码（浏览器未自动填充）",
    "请确认 Chrome 已保存 xueqiu.com 的账号密码并勾选“自动登录”，或用 --user/--pass 传入；也可加 --wait-manual 30 手动输入",
  );
}

/** 「阅读并同意」是 <i class="... newLogin_nochecked_xxx">，去掉 nochecked 即已勾选 */
async function readTermsState(page) {
  try {
    return await page.evaluate(`(() => {
      const label = [...document.querySelectorAll('label')].find((l) => String(l.textContent || '').includes('阅读并同意'));
      if (!label) return { found: false };
      const i = label.querySelector('i');
      if (!i) return { found: false };
      return { found: true, checked: !String(i.className || '').includes('nochecked'), cls: String(i.className || '') };
    })()`);
  } catch {
    return { found: false };
  }
}

async function ensureTermsAgreed(page) {
  let st = await readTermsState(page);
  if (!st.found) {
    log.warn("未找到「阅读并同意」勾选框，跳过（页面可能已改版）");
    return;
  }
  if (st.checked) return;

  log.info("勾选「阅读并同意」…");
  await page.evaluate(`(() => {
    const label = [...document.querySelectorAll('label')].find((l) => String(l.textContent || '').includes('阅读并同意'));
    const i = label && label.querySelector('i');
    if (i) i.click();
    else if (label) label.click();
    return true;
  })()`);
  await page.sleep(0.3);

  st = await readTermsState(page);
  if (!st.checked) {
    // 某些版本点击 <i> 无效，改点整行 label
    await page.evaluate(`(() => {
      const label = [...document.querySelectorAll('label')].find((l) => String(l.textContent || '').includes('阅读并同意'));
      if (label) label.click();
      return true;
    })()`);
    await page.sleep(0.3);
    st = await readTermsState(page);
  }
  if (!st.checked) {
    throw new CommandExecutionError(
      `「阅读并同意」勾选失败（class: ${st.cls || "?"}）`,
      "请在浏览器窗口中手动勾选后再重试",
    );
  }
}

async function findSubmitPos(page) {
  try {
    return await page.evaluate(`(() => {
      const els = [...document.querySelectorAll('div')];
      for (const el of els) {
        if (!String(el.className || '').includes('login__btn')) continue;
        if (String(el.textContent || '').replace(/\\s+/g, '') !== '登录') continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }
      return null;
    })()`);
  } catch {
    return null;
  }
}

// ============================ 第 2 步：极验滑块 ============================

/**
 * 在页面内定位极验滑块缺口（该函数会被序列化后在浏览器执行，不能引用 Node 变量）。
 *
 * 极验 slide 型验证码有三张同尺寸 canvas：
 *   - geetest_canvas_bg     背景图（带缺口）
 *   - geetest_canvas_slice  拼图块（带 alpha）
 *   - geetest_canvas_fullbg 完整图（display:none，但像素已绘制）
 * 用 bg 与 fullbg 做像素差分得到缺口区域（左侧拼图块自身的差异区域要排除），
 * 再用 slice 的 alpha 包围盒拿到拼图块起始位置，二者相减即为拖动距离。
 * fullbg 不可用时回退到「亮度残差 × 拼图掩码」（缺口偏暗）。
 */
async function detectGapInPage() {
  const bg = document.querySelector(".geetest_canvas_bg");
  const slice = document.querySelector(".geetest_canvas_slice");
  const fullbg = document.querySelector(".geetest_canvas_fullbg");
  if (!bg || !slice || !bg.width || !slice.width) {
    return { ok: false, reason: "滑块 canvas 尚未创建" };
  }

  const W = bg.width;
  const H = bg.height;
  const read = (canvas) => canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const bgData = read(bg);
  const sliceData = read(slice);

  // 拼图块 alpha 包围盒
  let pMinX = W;
  let pMinY = H;
  let pMaxX = -1;
  let pMaxY = -1;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (sliceData[(y * W + x) * 4 + 3] > 127) {
        if (x < pMinX) pMinX = x;
        if (y < pMinY) pMinY = y;
        if (x > pMaxX) pMaxX = x;
        if (y > pMaxY) pMaxY = y;
      }
    }
  }
  if (pMaxX < 0) return { ok: false, reason: "拼图块 alpha 为空（图片可能还在加载）" };
  const pieceW = pMaxX - pMinX + 1;
  const pieceH = pMaxY - pMinY + 1;

  // ---- 方案 A：bg vs fullbg 像素差分 ----
  let fbData = null;
  if (fullbg && fullbg.width === W && fullbg.height === H) {
    try {
      const data = read(fullbg);
      let nonZero = 0;
      for (let i = 0; i < data.length; i += 97) if (data[i] || data[i + 1] || data[i + 2]) nonZero += 1;
      if (nonZero > 50) fbData = data;
    } catch {
      fbData = null;
    }
  }

  let holeLeft = -1;
  let holeTop = -1;
  let method = "diff";

  if (fbData) {
    const colCount = new Int32Array(W);
    const rowCount = new Int32Array(H);
    const startX = pMaxX + 3; // 排除左侧拼图块自身的差分区域
    for (let y = 0; y < H; y += 1) {
      for (let x = startX; x < W; x += 1) {
        const i = (y * W + x) * 4;
        const d = Math.abs(fbData[i] - bgData[i]) + Math.abs(fbData[i + 1] - bgData[i + 1]) + Math.abs(fbData[i + 2] - bgData[i + 2]);
        if (d > 45) {
          colCount[x] += 1;
          rowCount[y] += 1;
        }
      }
    }
    // 取第一个达到「列内命中至少 20% 高度」的连续列区间
    const need = Math.max(3, Math.round(pieceH * 0.2));
    let runStart = -1;
    for (let x = startX; x <= W; x += 1) {
      const hit = x < W && colCount[x] >= need;
      if (hit && runStart < 0) runStart = x;
      if (!hit && runStart >= 0) {
        const width = x - runStart;
        if (width >= pieceW * 0.5 && width <= pieceW * 1.8) {
          holeLeft = runStart;
          let top = -1;
          let bottom = -1;
          for (let y = 0; y < H; y += 1) {
            if (rowCount[y] > 0 && top < 0) top = y;
            if (rowCount[y] > 0) bottom = y;
          }
          holeTop = top >= 0 ? top : -1;
          break;
        }
        runStart = -1;
      }
    }
    if (holeLeft < 0) method = "residual";
  } else {
    method = "residual";
  }

  // ---- 方案 B：亮度残差 × 拼图掩码（缺口偏暗） ----
  if (holeLeft < 0) {
    const gray = new Float32Array(W * H);
    for (let i = 0; i < W * H; i += 1) {
      gray[i] = 0.299 * bgData[i * 4] + 0.587 * bgData[i * 4 + 1] + 0.114 * bgData[i * 4 + 2];
    }
    const R = 10;
    const integral = new Float64Array((W + 1) * (H + 1));
    for (let y = 0; y < H; y += 1) {
      let row = 0;
      for (let x = 0; x < W; x += 1) {
        row += gray[y * W + x];
        integral[(y + 1) * (W + 1) + x + 1] = integral[y * (W + 1) + x + 1] + row;
      }
    }
    const blur = (x, y) => {
      const x1 = Math.max(0, x - R);
      const x2 = Math.min(W - 1, x + R);
      const y1 = Math.max(0, y - R);
      const y2 = Math.min(H - 1, y + R);
      const s = integral[(y2 + 1) * (W + 1) + x2 + 1] - integral[y1 * (W + 1) + x2 + 1]
        - integral[(y2 + 1) * (W + 1) + x1] + integral[y1 * (W + 1) + x1];
      return s / ((x2 - x1 + 1) * (y2 - y1 + 1));
    };

    const yFrom = Math.max(0, pMinY - 2);
    const yTo = Math.min(H - pieceH, pMinY + 2);
    let best = { score: Infinity, x: 0, y: 0 };
    for (let y = yFrom; y <= yTo; y += 1) {
      for (let x = pMaxX + 3; x <= W - pieceW; x += 1) {
        let score = 0;
        let n = 0;
        for (let yy = 0; yy < pieceH; yy += 2) {
          for (let xx = 0; xx < pieceW; xx += 2) {
            if (sliceData[((yy + pMinY) * W + (xx + pMinX)) * 4 + 3] <= 127) continue;
            score += gray[(y + yy) * W + (x + xx)] - blur(x + xx, y + yy);
            n += 1;
          }
        }
        if (!n) continue;
        score /= n;
        if (score < best.score) best = { score, x, y };
      }
    }
    if (!Number.isFinite(best.score) || best.score >= 0) {
      return { ok: false, reason: `未找到缺口（残差 ${best.score}），method=${method}` };
    }
    holeLeft = best.x;
    holeTop = best.y;
  }

  const bgRect = bg.getBoundingClientRect();
  const scale = bgRect.width / W;
  const moveCss = (holeLeft - pMinX) * scale;

  const sliderRect = document.querySelector(".geetest_slider")?.getBoundingClientRect();
  const buttonRect = document.querySelector(".geetest_slider_button")?.getBoundingClientRect();
  const maxMove = sliderRect && buttonRect ? sliderRect.width - buttonRect.width : 0;

  return {
    ok: true,
    method,
    holeLeft,
    holeTop,
    pieceLeft: pMinX,
    pieceW,
    pieceH,
    scale,
    moveCss,
    maxMove,
    feasible: !maxMove || (moveCss >= -2 && moveCss <= maxMove + 2),
  };
}

/** 滑块状态快照（是否就绪 / 文案 / 结果提示） */
const CAPTCHA_STATUS_SCRIPT = `(() => {
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
  };
  const bg = document.querySelector(${JSON.stringify(SEL.captchaBg)});
  const btn = document.querySelector(${JSON.stringify(SEL.sliderButton)});
  const title = document.querySelector(${JSON.stringify(SEL.resultTitle)});
  const content = document.querySelector(${JSON.stringify(SEL.resultContent)});
  const tip = document.querySelector(${JSON.stringify(SEL.sliderTip)});
  let sig = '';
  if (bg && bg.width) {
    const d = bg.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, bg.width, bg.height).data;
    let h = 0;
    for (let i = 0; i < d.length; i += 401) h = (h * 31 + d[i]) % 1000000007;
    sig = bg.width + 'x' + bg.height + ':' + h;
  }
  return {
    ready: !!bg && !!btn && bg.width > 0 && parseFloat(getComputedStyle(btn).opacity || '0') > 0.5,
    sig,
    title: vis(title) ? String(title.textContent || '').trim() : '',
    content: vis(content) ? String(content.textContent || '').trim() : '',
    tip: tip ? String(tip.textContent || '').trim() : '',
    error: vis(document.querySelector(${JSON.stringify(SEL.panelError)})),
    success: vis(document.querySelector(${JSON.stringify(SEL.panelSuccess)})),
  };
})()`;

async function readCaptchaStatus(page) {
  try {
    return await page.evaluate(CAPTCHA_STATUS_SCRIPT);
  } catch {
    return null;
  }
}

/** CDP 原生拖动滑块：先缓动后减速，带轻微抖动与停顿，模拟人手 */
async function dragSlider(page, rect, distance) {
  const x0 = rect.x + rect.width / 2;
  const y0 = rect.y + rect.height / 2;
  const target = Math.max(0, distance);
  const duration = DRAG_DURATION_MIN_MS + Math.random() * (DRAG_DURATION_MAX_MS - DRAG_DURATION_MIN_MS);

  await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0, y: y0 });
  await page.sleep(0.12);
  await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: x0, y: y0, button: "left", clickCount: 1 });
  await page.sleep(0.08);

  const steps = DRAG_STEPS;
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    // easeOutQuart：起步快、收尾慢，符合人手拖动
    const eased = 1 - (1 - t) ** 4;
    const x = x0 + target * eased + (i < steps ? (Math.random() - 0.5) * 1.2 : 0);
    const y = y0 + (Math.random() - 0.5) * 1.2;
    await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
    // 前段步长间隔略大、末段更慢，整体落在 duration 内
    const stepMs = (duration / steps) * (0.6 + 0.8 * t) / 1.1;
    await page.sleep(Math.max(0.008, stepMs / 1000));
  }

  // 到点后的微小停顿再松手
  await page.sleep(0.06 + Math.random() * 0.08);
  await page.cdp("Input.dispatchMouseEvent", {
    type: "mouseReleased", x: x0 + target, y: y0, button: "left", clickCount: 1,
  });
}

/** 等待校验结果：成功（验证码层关闭/登录推进）/ 失败（图片刷新、失败文案）/ 致命 */
async function waitCaptchaOutcome(page, { sigBefore, timeoutMs }) {
  return waitUntil(page, timeoutMs, async () => {
    if (!(await isCaptchaOpen(page))) return { ok: true, reason: "captcha-closed" };
    const st = await readCaptchaStatus(page);
    if (!st) return null;
    if (st.error) return { ok: false, fatal: true, reason: st.title || st.content || "验证异常" };
    if (/次数过多|失败次数|限制/.test(`${st.title}${st.content}`)) {
      return { ok: false, fatal: true, reason: `${st.title}${st.content}` };
    }
    if (st.success || /成功/.test(st.title)) return { ok: true, reason: "success-panel" };
    if (sigBefore && st.sig && st.sig !== sigBefore) return { ok: false, reason: "challenge-refreshed" };
    if (/失败|未通过|重试/.test(`${st.title}${st.content}`) && /\S/.test(`${st.title}${st.content}`)) {
      return { ok: false, reason: `${st.title}${st.content}` };
    }
    return null;
  }, 300);
}

/**
 * 完成极验滑块验证。成功返回 { attempts }；失败抛错。
 * 每次失败极验都会换一张图，必须重新检测缺口。
 */
async function solveCaptcha(page, maxAttempts) {
  let lastReason = "";

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    // 图片就绪：canvas 有内容 + 滑块透明度恢复
    const ready = await waitUntil(page, CAPTCHA_IMAGE_WAIT_MS, async () => {
      const st = await readCaptchaStatus(page);
      return st?.ready && st.sig && !st.sig.startsWith("0x") ? st : null;
    }, 400);
    if (!ready) {
      throw new CommandExecutionError(
        "极验滑块图片加载超时",
        "请检查网络能否访问 static.geetest.com，或稍后重试",
      );
    }

    // 连续两次签名一致才认为图片不再变化（避免拖到一半换图）
    const stable = await waitUntil(page, 6_000, async () => {
      const a = await readCaptchaStatus(page);
      await page.sleep(0.4);
      const b = await readCaptchaStatus(page);
      return a?.sig && a.sig === b?.sig ? b : null;
    }, 300);
    const sigBefore = (stable || ready).sig;

    let geom;
    try {
      geom = await page.evaluate(`(${detectGapInPage.toString()})()`);
    } catch (e) {
      throw new CommandExecutionError(`滑块缺口检测失败: ${e?.message || e}`);
    }
    if (!geom?.ok) {
      throw new CommandExecutionError(
        `未能定位滑块拼图缺口: ${geom?.reason || "未知原因"}`,
        "登录页可能改版；可将该页面报给插件维护者",
      );
    }

    const rect = await page.evaluate(`(() => {
      const b = document.querySelector(${JSON.stringify(SEL.sliderButton)});
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    })()`);
    if (!rect || rect.width <= 0) {
      throw new CommandExecutionError("未找到可见的滑块拖柄（.geetest_slider_button）");
    }

    log.info(
      `第 ${attempt}/${maxAttempts} 次拖动滑块：缺口 x=${geom.holeLeft}px（${geom.method}），拼图块 x=${geom.pieceLeft}px，位移 ${geom.moveCss.toFixed(1)}px`,
    );
    if (!geom.feasible) {
      log.warn(`位移超出滑块行程（最大 ${geom.maxMove.toFixed(1)}px），可能检测有偏差，仍尝试拖动`);
    }

    await ensureVisible(page, "拖动滑块验证");
    await dragSlider(page, rect, geom.moveCss);

    const outcome = await waitCaptchaOutcome(page, { sigBefore, timeoutMs: CAPTCHA_RESULT_WAIT_MS });
    if (outcome?.ok) {
      log.success(`滑块验证通过（第 ${attempt} 次，${outcome.reason}）`);
      return { attempts: attempt };
    }
    if (outcome?.fatal) {
      throw new CommandExecutionError(
        `极验滑块验证被限制: ${outcome.reason}`,
        "请在浏览器窗口中手动完成一次滑块，或稍后重试；不要高频重跑以免触发风控",
      );
    }

    lastReason = outcome?.reason || "等待校验结果超时";
    if (attempt < maxAttempts) {
      log.warn(`滑块验证未通过（${lastReason}），等待新图片后重试…`);
      await waitUntil(page, 10_000, async () => {
        const st = await readCaptchaStatus(page);
        return st?.ready && st.sig && st.sig !== sigBefore ? st : null;
      }, 400);
    }
  }

  throw new CommandExecutionError(
    `滑块验证 ${maxAttempts} 次均未通过（最后原因: ${lastReason || "未知"}）`,
    "可在浏览器窗口手动完成滑块验证后重试；频繁失败会触发风控",
  );
}

// ============================ 登录流程 ============================

/** 点击登录后的状态机：成功 / 滑块验证 / 错误提示 */
async function waitForLoginOutcome(page, { maxAttempts }) {
  const deadline = Date.now() + POST_SUBMIT_WAIT_MS;
  let captchaRounds = 0;
  let sliderAttempts = 0;
  let lastError = "";
  let lastDiagAt = Date.now();
  let lastDiag = null;
  let diagCount = 0;

  while (Date.now() < deadline) {
    // 存活探测：登录若触发整页跳转，旧 targetId 会失效（stale page identity），
    // 后续 evaluate/getCookies 全部静默失败。这里主动发现并重新绑定页面。
    const alive = await page.evaluate("1").then(() => true).catch((e) => e);
    if (alive !== true) {
      if (/stale page identity|Page not found/i.test(String((alive && alive.message) || alive))) {
        log.warn("登录过程中页面被刷新/跳转，重新打开首页确认登录态…");
        try {
          await page.goto(LOGIN_URL);
        } catch (e2) {
          throw new CommandExecutionError(
            `登录过程中页面被刷新且无法恢复: ${(e2 && e2.message) || e2}`,
            "请确认浏览器窗口未被关闭，稍后重试",
          );
        }
        const recovered = await readLoginState(page);
        if (recovered.loggedIn) {
          log.success(`登录成功：u=${recovered.u}`);
          return { finalUrl: await liveUrl(page), sliderAttempts };
        }
        throw new CommandExecutionError(
          "登录过程中页面被刷新/跳转，未登录成功",
          "可重跑；若反复出现，请在浏览器窗口中完成登录并确认网页未被脚本/扩展刷新",
        );
      }
      throw new CommandExecutionError(`页面状态异常: ${String((alive && alive.message) || alive)}`);
    }

    // 超时排障：前两次打印页面状态
    if (Date.now() - lastDiagAt >= 6_000) {
      lastDiagAt = Date.now();
      lastDiag = await probeLoginDom(page);
      diagCount += 1;
      if (diagCount <= 2) log.info(`等待登录结果：${JSON.stringify(lastDiag)}`);
    }

    const state = await readLoginState(page);
    if (state.loggedIn) {
      log.success(`登录成功：u=${state.u}`);
      return { finalUrl: await liveUrl(page), sliderAttempts };
    }

    if (await isCaptchaOpen(page)) {
      if (captchaRounds >= MAX_CAPTCHA_ROUNDS) {
        throw new CommandExecutionError(
          `已连续处理 ${MAX_CAPTCHA_ROUNDS} 轮滑块验证仍未登录成功`,
          "雪球风控可能要求更换登录方式；请稍后再试或改用手机验证码登录",
        );
      }
      captchaRounds += 1;
      log.info(`检测到极验滑块安全验证（第 ${captchaRounds} 轮）`);
      const res = await solveCaptcha(page, maxAttempts);
      sliderAttempts += res.attempts;
      // 滑块通过后页面会自动继续提交登录，继续轮询
      continue;
    }

    const st = await readErrorState(page);
    const texts = st.texts.filter(Boolean);
    if (texts.length) {
      lastError = texts.join(" / ");
      // 密码登录已被服务端受理（滑块已过），但雪球风控要求改用其他登录方式。
      // 这一步是密码登录流程的终点，按成功返回，由调用方决定后续是否人工扫码/短信登录。
      if (OTHER_METHOD_RE.test(lastError)) {
        const finalUrl = await liveUrl(page);
        log.success(`密码登录 + 滑块验证已完成；雪球要求改用其他登录方式：${lastError}`);
        return { finalUrl, sliderAttempts, otherMethodRequired: true, message: lastError };
      }
      if (FATAL_ERROR_RE.test(lastError)) {
        throw new AuthRequiredError(
          LOGIN_HOST,
          `雪球登录被服务器拒绝: ${lastError}`,
          "请核对浏览器保存的用户名/密码，或用 --user/--pass 显式登录；错误重试只会加深风控，不要盲目重跑",
        );
      }
      if (/同意|协议/.test(lastError)) {
        throw new CommandExecutionError(
          `雪球提示需要先同意服务协议: ${lastError}`,
          "请确认「阅读并同意」已勾选后重试",
        );
      }
    }

    await page.sleep(POLL_MS / 1000);
  }

  throw new CommandExecutionError(
    `登录未完成（等待跳转超时）; 页面: ${(await liveUrl(page)).slice(0, 160)}; 状态: ${JSON.stringify(lastDiag)}`,
    lastError ? `最后原因: ${lastError}` : "点击登录后未登录成功，可能是网络/风控异常，可稍后重试",
  );
}

// ============================ 命令注册 ============================

cli({
  site: SITE,
  name: "login-xueqiu",
  description:
    "自动登录雪球（xueqiu.com）：登录弹窗切到账号密码登录，浏览器自动填充记住的用户名/密码，勾选阅读并同意后点击登录；出现极验滑块安全验证时自动识别拼图缺口并拖动通过",
  access: "write",
  example:
    "opencli stock login-xueqiu                        # 浏览器记住的凭据 + 自动滑块\nopencli stock login-xueqiu --user u --pass p      # 命令行凭据覆盖\nopencli stock login-xueqiu --wait-manual 30       # 等待人工填写凭据后自动继续",
  domain: LOGIN_HOST,
  strategy: Strategy.UI,
  browser: true,
  // Chrome 对隐藏/遮挡窗口拒绝可信输入（autofill、点击、拖动），强制前台。
  defaultWindowMode: "foreground",
  // 持久会话：登录后保留 tab，雪球 Cookie 供后续复用。
  siteSession: "persistent",
  args: [
    { name: "user", type: "string", default: "", help: "用户名（手机号/邮箱）；缺省使用浏览器记住的凭据" },
    { name: "pass", type: "string", default: "", help: "密码；缺省使用浏览器记住的凭据" },
    { name: "wait-manual", type: "int", default: 0, help: "浏览器未自动填充时等待人工输入凭据的秒数（默认 0=不等待）" },
    { name: "max-attempts", type: "int", default: 3, help: "单轮滑块验证的最大拖动次数（1-6）" },
    { name: "timeout", type: "int", default: 180, help: "整条命令超时秒数（登录 + 滑块全程，默认 180）" },
  ],
  columns: ["status", "user", "credentialSource", "sliderAttempts", "finalUrl", "note"],
  func: async (page, kwargs) => {
    const user = String(kwargs.user || "").trim();
    const pass = String(kwargs.pass || "");
    if ((user && !pass) || (!user && pass)) {
      throw new ArgumentError("user 与 pass 必须同时提供，或都省略以使用浏览器记住的凭据");
    }
    const manualWaitSec = Math.max(0, Math.min(600, Number(kwargs["wait-manual"]) || 0));
    const maxAttempts = Number(kwargs["max-attempts"]);
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 6) {
      throw new ArgumentError("max-attempts must be an integer between 1 and 6");
    }

    const result = (status, detectedUser, credentialSource, sliderAttempts, finalUrl, note = "") => [{
      status,
      user: detectedUser || user,
      credentialSource,
      sliderAttempts,
      finalUrl,
      note,
    }];

    log.info(`打开 ${LOGIN_URL}`);
    await page.goto(LOGIN_URL);
    // 复用持久会话时，上一次运行的标签页可能已被回收，首次 evaluate 会报
    // “stale page identity”；清掉缓存的活动页再导航一次即可恢复。
    try {
      await page.evaluate("location.href");
    } catch (e) {
      if (/stale page identity|Page not found/i.test(String((e && e.message) || e))) {
        log.warn("浏览器标签页已失效，重新打开首页…");
        try { page.setActivePage?.(undefined); } catch { /* ignore */ }
        await page.goto(LOGIN_URL);
      }
    }

    const initialState = await readLoginState(page);
    if (initialState.loggedIn) {
      const finalUrl = await liveUrl(page);
      log.success(`已在登录状态：u=${initialState.u}`);
      return result("already_logged_in", "", "none", 0, finalUrl);
    }

    await ensureVisible(page, "切换到账号密码登录");

    // ---- 第 1 步：切到账号密码登录 + 凭据 + 同意协议 ----
    const tab = await waitLoginModal(page, LOGIN_PAGE_WAIT_MS);
    if (!tab) {
      const state = await readLoginState(page);
      if (state.loggedIn) {
        return result("already_logged_in", "", "none", 0, await liveUrl(page));
      }
      const dom = await probeLoginDom(page);
      throw new CommandExecutionError(
        `未能定位雪球登录弹窗（${LOGIN_URL}）：${JSON.stringify(dom)}`,
        "请确认网络可访问 xueqiu.com，且浏览器扩展/调试桥已连接",
      );
    }

    log.info("切换到「账号密码登录」…");
    try {
      await clickPoint(page, tab);
    } catch {
      await page
        .evaluate(`(() => { const a = [...document.querySelectorAll('a')].find((x) => String(x.textContent || '').trim() === '账号密码登录'); if (a) a.click(); return true; })()`)
        .catch(() => {});
    }

    // 账号密码表单出现（用户名输入框可见且尺寸稳定）
    const formReady = await waitUntil(page, 15_000, async () => {
      return (await isVisible(page, SEL.user)) ? (await readCredentials(page).catch(() => null)) : null;
    }, 400);
    if (!formReady) {
      const dom = await probeLoginDom(page);
      throw new CommandExecutionError(
        `账号密码登录表单未出现（${SEL.user} 不可见）：${JSON.stringify(dom)}`,
        "登录页可能改版或被浮层拦截",
      );
    }
    await page.sleep(0.4);

    const { credentialSource, detectedUser } = await ensureCredentials(page, {
      user, pass, manualWaitSec,
    });

    await ensureTermsAgreed(page);

    // ---- 提交登录 ----
    await ensureVisible(page, "点击登录");
    const submitPos = await findSubmitPos(page);
    if (!submitPos) {
      throw new CommandExecutionError(
        "未找到「登录」按钮（div[class*=login__btn]）",
        "登录页可能改版；可截图报给插件维护者",
      );
    }
    log.info("点击登录…");
    const reqBefore = await countRequests(page);
    await clickPoint(page, submitPos);

    // 点击后的反应：极验浮层 / 错误提示 / 登录请求 / 已登录。
    // 不要只看 1.5s 的请求数：极验加载、账号风控都可能晚于这个窗口，
    // 过早补 JS 点击会造成重复提交，甚至触发整页表单 POST 导致页面句柄失效。
    const reacted = await waitUntil(page, 5_000, async () => {
      if (await isCaptchaOpen(page)) return { via: "captcha" };
      if ((await readLoginState(page)).loggedIn) return { via: "logged-in" };
      const err = await readErrorState(page);
      if (err.texts.length) return { via: "error" };
      return (await countRequests(page)) > reqBefore ? { via: "request" } : null;
    }, 250);
    if (!reacted) {
      // 该页把提交绑在 JS 事件上，CDP 点击偶尔不生效，补一次 JS click
      log.info("点击 5 秒内无验证码/登录请求，改用 JS 点击…");
      await page
        .evaluate(`(() => {
          const el = [...document.querySelectorAll('div')].find((d) => String(d.className || '').includes('login__btn') && String(d.textContent || '').replace(/\\s+/g, '') === '登录');
          if (el) el.click();
          return true;
        })()`)
        .catch(() => {});
    }

    // ---- 第 2 步：极验滑块 / 登录结果 ----
    const outcome = await waitForLoginOutcome(page, { maxAttempts });
    if (outcome.otherMethodRequired) {
      return result(
        "password_verified",
        detectedUser,
        credentialSource,
        outcome.sliderAttempts,
        outcome.finalUrl,
        `账号密码 + 滑块已完成，雪球要求改用其他登录方式（短信/二维码）：${outcome.message}`,
      );
    }
    return result("logged_in", detectedUser, credentialSource, outcome.sliderAttempts, outcome.finalUrl);
  },
});
