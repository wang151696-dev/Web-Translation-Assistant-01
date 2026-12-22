/**
 * Content script：整页翻译主流程
 *
 * 流程：
 *   提取文本节点 -> 分批 -> 调引擎 -> 回填 -> 报告进度
 */

(function () {
  'use strict';

  // 防止重复注入（manifest 声明注入 + 动态注入 或 多次 reload）
  if (window.__wtInitialized) {
    // 已经初始化过，只需要确保监听器存在即可（listener 是幂等的）
    // 但为了简单，这里直接返回；如果需要支持“扩展 reload 后无需刷新”，
    // 动态注入发生在 background 检测到没有时，此时 flag 不存在。
    // 如果 flag 已存在，说明本次页面生命周期里脚本已跑过。
    return;
  }
  window.__wtInitialized = true;

  WTLogger.log('content script 已加载', location.href);

  const BATCH_SIZE = 5; // 每批段落数。5 段一批，单次生成快，避免超时
  const STORAGE_KEY = 'wt_config';

  let running = false;
  // 每次翻译 / 还原都会递增。异步流程（分批请求、动态监听启动）
  // 结束后先比对 generation，不一致说明期间用户又点了还原或重新翻译，
  // 必须丢弃过期结果，避免「点了还原却又被翻回来」。
  let generation = 0;

  /** 读取用户配置 */
  async function getConfig() {
    try {
      const stored = await chrome.storage.sync.get(STORAGE_KEY);
      const cfg = Object.assign(
        {
          targetLang: 'zh-CN',
          sourceLang: 'auto',
          backend: 'openai',
          apiKey: '',
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
          maxTokens: 4096,
          timeoutMs: 15000,
          glossary: '',
        },
        stored[STORAGE_KEY] || {}
      );
      // 只保留 API Key 模式，旧配置里的其它后端一律忽略
      cfg.backend = 'openai';
      return cfg;
    } catch (e) {
      return {
        targetLang: 'zh-CN', sourceLang: 'auto', backend: 'openai', apiKey: '',
        baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat',
        maxTokens: 4096, timeoutMs: 15000, glossary: '',
      };
    }
  }

  /** 在页面顶部显示状态条 */
  function showStatus(text, isError) {
    let bar = document.getElementById('wt-status-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'wt-status-bar';
      bar.style.cssText = [
        'position:fixed', 'top:12px', 'left:50%', 'transform:translateX(-50%)',
        'z-index:2147483647', 'padding:8px 16px', 'border-radius:6px',
        'font:13px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif',
        'box-shadow:0 2px 12px rgba(0,0,0,.18)', 'pointer-events:none',
        'transition:opacity .25s', 'max-width:80vw',
      ].join(';');
      document.documentElement.appendChild(bar);
    }
    bar.textContent = text;
    bar.style.background = isError ? '#d93025' : '#1a73e8';
    bar.style.color = '#fff';
    bar.style.opacity = '1';
    clearTimeout(bar._timer);
    bar._timer = setTimeout(function () {
      bar.style.opacity = '0';
    }, isError ? 5000 : 2000);
  }

  /** 注入译文样式 */
  function injectStyles() {
    if (document.getElementById('wt-style')) return;
    const style = document.createElement('style');
    style.id = 'wt-style';
    style.textContent = [
      '.wt-translated {',
      '  display:block;',
      '  margin-top:2px;',
      '  color:#0b57d0;',
      '  font-size:.95em;',
      '  line-height:1.6;',
      '}',
      'body.wt-active .wt-translated {',
      '  border-left:2px solid rgba(11,87,208,.35);',
      '  padding-left:8px;',
      '}',
    ].join('\n');
    document.documentElement.appendChild(style);
  }

  /**
   * 翻译一批文本节点并写回页面。
   * 整页翻译和动态内容翻译共用这段逻辑。
   *
   * @param {Array<{node: Text, text: string}>} items
   * @param {object} config
   * @param {(done:number,total:number)=>void} [onProgress]
   * @param {()=>boolean} [shouldContinue] 每批请求后调用，返回 false 则丢弃结果
   */
  async function translateItems(items, config, onProgress, shouldContinue) {
    if (!items.length) return 0;

    const texts = items.map((i) => i.text);
    const batches = WTEngine.chunk(texts, BATCH_SIZE);
    const allTranslations = [];

    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i];
      // 源语言：显式指定就用指定的；auto 则用页面文本启发式检测
      const sourceLang = config.sourceLang && config.sourceLang !== 'auto'
        ? config.sourceLang
        : WTEngine.detectSourceLang(batch.slice(0, 5).join(' '));
      const translations = await WTEngine.translateAll(batch, {
        source: sourceLang,
        target: config.targetLang,
        backend: config.backend,
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
        model: config.model,
        maxTokens: config.maxTokens,
        timeoutMs: config.timeoutMs,
        glossary: config.glossary,
      });
      // 请求期间用户点了还原 / 重新翻译，丢弃这批结果
      if (shouldContinue && !shouldContinue()) return 0;
      allTranslations.push.apply(allTranslations, translations);

      if (onProgress) {
        onProgress(Math.min((i + 1) * BATCH_SIZE, texts.length), texts.length);
      }
    }

    if (shouldContinue && !shouldContinue()) return 0;
    return WTDom.applyTranslations(items, allTranslations, config.targetLang);
  }

  /**
   * 开启动态内容监听。
   * 后续新增的文本（SPA 路由切换、无限滚动、异步加载）会自动跟进翻译。
   */
  function startDynamicWatcher(gen) {
    getConfig().then((config) => {
      // 翻译完成后用户又点了还原，不再启动监听
      if (gen !== generation) return;
      WTWatcher.start({
        config: config,
        translate: translateItems,
        onNotice: (msg) => showStatus(msg),
      });
      startSpaWatcher();
    });
  }

  /** 停止动态监听 */
  function stopDynamicWatcher() {
    WTWatcher.stop();
    stopSpaWatcher();
  }

  /* ---------------- SPA 路由切换检测 ---------------- */

  let spaTimer = null;
  let lastUrl = location.href;

  /**
   * SPA 路由切换时，页面内容被整体替换。
   * 这里通过轮询 URL 变化 + 监听 popstate/hashchange 来感知，
   * 触发一次全量重扫，让新路由的内容也被翻译。
   */
  function startSpaWatcher() {
    if (spaTimer) return;
    lastUrl = location.href;

    spaTimer = setInterval(() => {
      if (location.href === lastUrl) return;
      lastUrl = location.href;
      // 路由变了：旧译文已随旧 DOM 移除，重新扫描整页
      WTDom.clearTranslated();
      WTWatcher.rescan();
    }, 800);

    // 前进/后退按钮
    window.addEventListener('popstate', onRouteChange);
    window.addEventListener('hashchange', onRouteChange);
  }

  function stopSpaWatcher() {
    if (spaTimer) {
      clearInterval(spaTimer);
      spaTimer = null;
    }
    window.removeEventListener('popstate', onRouteChange);
    window.removeEventListener('hashchange', onRouteChange);
  }

  function onRouteChange() {
    lastUrl = location.href;
    WTDom.clearTranslated();
    WTWatcher.rescan();
  }

  /** 主流程：翻译整个页面 */
  async function translatePage() {
    if (running) {
      WTLogger.log('翻译进行中，忽略重复点击');
      showStatus('翻译进行中，请稍候…');
      return;
    }
    running = true;
    const gen = ++generation;

    try {
      const config = await getConfig();
      if (gen !== generation) return;
      injectStyles();

      const items = WTDom.extractTextNodes(document.body);
      WTLogger.log('提取到待翻译文本', items.length + ' 段');
      if (!items.length) {
        WTLogger.warn('未找到可翻译的文本');
        showStatus('未找到可翻译的文本', true);
        return;
      }

      showStatus(`正在翻译 0/${items.length} 段…`);
      const written = await translateItems(items, config, (done, total) => {
        if (gen !== generation) return;
        showStatus(`正在翻译 ${done}/${total} 段…`);
      }, () => gen === generation);
      if (gen !== generation) return;

      document.body.classList.add('wt-active');
      WTLogger.log('翻译完成', written + ' 段');
      showStatus(`翻译完成，共 ${written} 段`);

      // 开启动态内容监听，后续新增内容自动跟进
      startDynamicWatcher(gen);
    } catch (err) {
      console.error('[WT] 翻译失败', err);
      const msg = err && err.message ? err.message : String(err);
      WTLogger.error('翻译失败', msg);
      showStatus('翻译失败：' + msg, true);
    } finally {
      // 只有当前流程仍然有效时才复位，避免把新流程的 running 标志清掉
      if (gen === generation) running = false;
    }
  }

  /** 还原原文 */
  function revertPage() {
    generation++;
    running = false; // 允许立即重新翻译
    stopDynamicWatcher();
    const n = WTDom.revertTranslations();
    document.body.classList.remove('wt-active');
    WTLogger.log('还原原文', n + ' 段');
    showStatus(`已还原 ${n} 段原文`);
  }

  /** 切换翻译/还原 */
  function toggle() {
    const has = document.querySelector('[data-wt-translated]');
    if (has) revertPage();
    else translatePage();
  }

  // 暴露给 popup 和 background 消息
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (msg && msg.type === 'WT_PING') {
      sendResponse({ ok: true });
      return false;
    }
    if (msg && msg.type === 'WT_TRANSLATE_PAGE') {
      WTLogger.log('收到消息 WT_TRANSLATE_PAGE');
      translatePage();
      sendResponse({ ok: true });
      return true;
    }
    if (msg && msg.type === 'WT_REVERT_PAGE') {
      WTLogger.log('收到消息 WT_REVERT_PAGE');
      revertPage();
      sendResponse({ ok: true });
      return true;
    }
    if (msg && msg.type === 'WT_TOGGLE_PAGE') {
      WTLogger.log('收到消息 WT_TOGGLE_PAGE');
      toggle();
      sendResponse({ ok: true });
      return true;
    }
    return false;
  });

  // 快捷键 Alt+T 由 background service worker 接收后转发 WT_TOGGLE_PAGE，
  // content script 环境收不到 chrome.commands.onCommand，不能在这里监听。

  // 标记 content script 已注入，供自动化测试与调试识别
  document.documentElement.setAttribute('data-wt-content-script', '1');

  window.__wtToggle = toggle;
})();
