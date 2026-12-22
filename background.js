import './logger.js';

/**
 * 统一日志（background 是模块作用域，import 是副作用挂 globalThis）
 * 直接用 bare WTLogger 会 ReferenceError，这里取 global 上的。
 */
const WTLogger = globalThis.WTLogger || { log() {}, warn() {}, error() {} };

/**
 * Background service worker
 *
 * 职责：
 * 1. 接收 popup 指令，转发给 content script
 * 2. 代理跨域 HTTP 请求（关键：绕开 CORS）
 *
 * 为什么需要代理：
 * MV3 里 content script 的跨域 fetch 受 CORS 约束，而有些服务端
 * （实测 OpenAI 官方 API 的 Cloudflare 边缘节点）在 CORS 预检响应里
 * 不返回 Access-Control-Allow-Origin，Chrome 会直接拦掉实际请求，
 * 表现为 “Failed to fetch”。
 * service worker 有 host_permissions，发跨域请求不受 CORS 限制，
 * 实测在 SW 里发同样的请求三个服务全部打通。
 *
 * 已修复的间歇性失效根因（2026-11）：
 * - MV3 的 content_scripts 声明注入只在页面首次加载时生效。
 *   扩展 reload、浏览器重启后，已打开的标签页里没有 content script。
 *   原来代码只做 sendMessage，失败后 popup 仍然无脑 window.close()，
 *   表现为“时好时坏、点了没反应、需要刷新页面”。
 * - 修复：增加 "scripting" 权限 + ensureContentScript（先 ping，不通则
 *   chrome.scripting.executeScript 动态注入 + 多次短 ping 确认 listener 就绪）。
 *   popup 的 send() 改为 await 后台真实返回，只在 ok 时才 close，否则显示错误。
 * - 快捷键和右键菜单同样走注入兜底。
 * - content.js 顶部加 __wtInitialized 幂等守卫，避免重复注入导致重复 listener。
 */

/** 声明式 content script 列表，用于动态注入（已打开的标签在扩展重载后不会自动有脚本） */
const CONTENT_SCRIPTS = ['logger.js', 'dom-utils.js', 'engine.js', 'watcher.js', 'content.js'];

/**
 * 确保目标标签页有 content script。
 * 先 ping 一下；ping 不通就用 scripting API 动态注入（顺序同 manifest）。
 * 注入后做几次短 ping 确认监听器已就绪，降低“注入后首条消息丢失”的概率。
 */
async function ensureContentScript(tabId) {
  // 先快速 ping
  try {
    const resp = await chrome.tabs.sendMessage(tabId, { type: 'WT_PING' });
    if (resp && resp.ok) return true;
  } catch (e) {
    // 正常：还没有 content script
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: CONTENT_SCRIPTS,
    });
  } catch (err) {
    WTLogger.error('动态注入 content script 失败', String(err && err.message ? err.message : err));
    return false;
  }

  // 注入后做几次短 ping 确认（最多 ~400ms）
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 80 + i * 20));
    try {
      const resp = await chrome.tabs.sendMessage(tabId, { type: 'WT_PING' });
      if (resp && resp.ok) return true;
    } catch (e) {
      // 继续等
    }
  }

  // 最后再试一次
  try {
    const resp = await chrome.tabs.sendMessage(tabId, { type: 'WT_PING' });
    return !!(resp && resp.ok);
  } catch (e) {
    return false;
  }
}

/**
 * 把动作转发给当前活动标签页。
 * 负责兜底注入 + 错误回传。
 */
async function forwardActionToTab(actionType) {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs && tabs[0];
  if (!tab || tab.id == null) {
    return { ok: false, error: '没有活动标签页' };
  }
  const injected = await ensureContentScript(tab.id);
  if (!injected) {
    return { ok: false, error: '无法在此页面注入脚本（可能是 chrome://、扩展页面或受限站点）' };
  }
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tab.id, { type: actionType }, (resp) => {
      const lastErr = chrome.runtime.lastError;
      if (lastErr) {
        WTLogger.warn('转发到标签页失败', lastErr.message);
        resolve({ ok: false, error: '标签页未响应（请刷新后重试）' });
      } else {
        resolve({ ok: true });
      }
    });
  });
}

chrome.runtime.onInstalled.addListener(() => {
  WTLogger.log('扩展已安装/更新');
  // 先清空再创建：扩展更新/重载时 onInstalled 会再次触发，
  // 直接 create 同一个 id 会抛 "Cannot create item with duplicate id"
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'wt-translate',
      title: '翻译此页面',
      contexts: ['page', 'selection'],
    });
  });
});

/**
 * 快捷键命令只能在后台 service worker 中收到
 * （content script 里监听 chrome.commands.onCommand 永远不会触发），
 * 收到后转发给当前标签页的 content script。
 * 同样需要兜底注入。
 */
chrome.commands.onCommand.addListener(async (command) => {
  WTLogger.log('快捷键触发', command);
  if (command !== 'toggle-translate') return;
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs && tabs[0];
  if (!tab || tab.id == null) return;
  const ok = await ensureContentScript(tab.id);
  if (ok) {
    chrome.tabs.sendMessage(tab.id, { type: 'WT_TOGGLE_PAGE' }, () => {
      void chrome.runtime.lastError;
    });
  }
});

// 右键菜单点击：原代码只创建了菜单却没处理点击，点了没反应
// 同样需要兜底注入。
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  WTLogger.log('右键菜单点击', info.menuItemId);
  if (info.menuItemId !== 'wt-translate' || !tab || tab.id == null) return;
  const ok = await ensureContentScript(tab.id);
  if (ok) {
    chrome.tabs.sendMessage(tab.id, { type: 'WT_TRANSLATE_PAGE' }, () => {
      void chrome.runtime.lastError;
    });
  }
});

/**
 * 在 service worker 里发一个跨域请求，并把结果原样带回给调用方。
 * 调用方（content script）会把它重建成一个 Response 对象，
 * 所以对上层代码来说跟直接 fetch 没区别。
 */
async function proxyFetch(req) {
  WTLogger.log('代理请求开始', req.url);
  const timeout = req.timeoutMs || 15000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(req.url, {
      method: (req.options && req.options.method) || 'GET',
      headers: (req.options && req.options.headers) || {},
      body: req.options ? req.options.body : undefined,
      // 不要带上任何 cookie，避免把浏览器的登录态泄露给第三方
      credentials: (req.options && req.options.credentials) || 'omit',
      signal: controller.signal,
    });
    const body = await res.text();
    const headers = {};
    try {
      res.headers.forEach((v, k) => { headers[k] = v; });
    } catch (e) { /* 某些环境下 headers 不可遍历，忽略 */ }
    WTLogger.log('代理请求完成', { 状态: res.status, 大小: body.length });
    return {
      ok: true,
      status: res.status,
      statusText: res.statusText,
      headers: headers,
      body: body,
    };
  } catch (err) {
    const isAbort = err && err.name === 'AbortError';
    const message = isAbort
      ? '请求超时（' + timeout + 'ms）'
      : '请求失败：' + (err && err.message ? err.message : String(err));
    WTLogger.error('代理请求失败', message);
    // 把超时标记带回去，调用方据此决定是否重试
    return { ok: false, error: message, timeout: isAbort };
  } finally {
    clearTimeout(timer);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'WT_POPUP_ACTION') {
    WTLogger.log('收到 popup 指令', msg.action);
    // 异步处理，转发 + 注入兜底 + 把真实结果告诉 popup
    forwardActionToTab(msg.action).then((result) => {
      if (!result.ok) {
        WTLogger.warn('popup 指令转发失败', result.error);
      } else {
        WTLogger.log('popup 指令已转发到标签页');
      }
      sendResponse(result);
    });
    return true; // 异步响应
  }

  // 内容脚本用来检测自己是否存在（动态注入前 ping）
  if (msg && msg.type === 'WT_PING') {
    sendResponse({ ok: true });
    return false;
  }

  // 跨域请求代理
  if (msg && msg.type === 'WT_HTTP_REQUEST') {
    proxyFetch(msg).then(sendResponse);
    return true; // 保持消息通道，等异步结果
  }

  return false;
});
