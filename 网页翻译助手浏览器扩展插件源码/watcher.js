/**
 * 动态内容监听
 *
 * 解决 SPA 路由切换、无限滚动、异步加载的内容在翻译后不再更新的问题。
 *
 * 四个必须处理的陷阱：
 *
 * 1. 自触发循环
 *    插入译文本身会触发 MutationObserver，若不区分就会无限循环。
 *    做法：记录所有由我们创建的译文节点（ourNodes），observer 回调时跳过。
 *
 * 2. 重复翻译
 *    译文是「插在原文旁边」，原文节点仍在 DOM 里，重新扫描会再翻一遍。
 *    做法：由 WTDom 维护已翻译节点标记，shouldTranslate 直接跳过。
 *
 * 3. 请求风暴
 *    页面可能短时间内产生上百次 mutation，逐个翻译会打爆接口。
 *    做法：收集到待译队列后做节流合并（DEBOUNCE），一次性批量翻译。
 *
 * 4. 并发冲突
 *    动态翻译与整页翻译可能同时发请求，后端限流会失败。
 *    做法：统一的任务队列，保证同一时刻只有一个翻译任务在跑。
 *
 * 说明：content script 不支持 ES Module，因此挂载到 globalThis。
 */

(function (root) {
  'use strict';

  /** 合并等待时间：mutation 停止后多久开始翻译 */
  const DEBOUNCE_MS = 600;

  /** 队列最长等待：即使一直在产生 mutation，也最多等这么久 */
  const MAX_WAIT_MS = 3000;

  /** 单次动态翻译的节点数上限，避免一次翻太多 */
  const MAX_NODES_PER_FLUSH = 60;

  let observer = null;
  let pendingNodes = new Set();   // 待翻译的文本节点
  let debounceTimer = null;
  let firstPendingAt = 0;
  let flushing = false;            // 是否正在执行翻译任务
  let queuedWhileFlushing = false; // 翻译期间又来了新内容
  let currentConfig = null;
  let translateFn = null;          // 由 content.js 注入的翻译函数
  let onNotice = null;             // 状态提示回调
  let generation = 0;              // start/stop 时递增，用于取消过期的翻译任务

  /** 我们自己创建的译文节点，用于过滤自触发 */
  const ourNodes = new WeakSet();

  /**
   * 标记一个节点是我们插入的（译文节点）。
   */
  function markOurNode(node) {
    if (node) ourNodes.add(node);
  }

  /**
   * 判断节点是否由我们插入。
   */
  function isOurNode(node) {
    if (!node) return false;
    if (ourNodes.has(node)) return true;
    // 译文 span 内部的所有节点都算我们的
    if (node.nodeType === 1 && node.hasAttribute && node.hasAttribute('data-wt-translated')) return true;
    if (node.parentElement && node.parentElement.closest && node.parentElement.closest('[data-wt-translated]')) {
      return true;
    }
    return false;
  }

  /**
   * 从新增/变更节点中收集待翻译的文本节点。
   */
  function collectTextNodes(node, out) {
    if (!node) return;

    // 我们自己插入的节点直接跳过（防自触发）
    if (isOurNode(node)) return;

    if (node.nodeType === Node.TEXT_NODE) {
      out.push(node);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;

    // 元素节点：递归收集其内的文本节点
    const items = WTDom.extractTextNodes(node);
    items.forEach((it) => out.push(it.node));
  }

  /**
   * observer 回调：收集新增内容并安排批量翻译。
   */
  function onMutations(mutations) {
    if (!pendingNodes) return;

    const found = [];

    mutations.forEach((m) => {
      // 新增子节点
      if (m.type === 'childList' && m.addedNodes) {
        m.addedNodes.forEach((n) => collectTextNodes(n, found));
      }
      // 文本内容被修改
      if (m.type === 'characterData' && m.target) {
        if (!isOurNode(m.target)) found.push(m.target);
      }
    });

    if (!found.length) return;

    // 去重：同一个节点只保留一次
    found.forEach((n) => {
      if (n && n.nodeType === Node.TEXT_NODE) pendingNodes.add(n);
    });

    scheduleFlush();
  }

  /**
   * 节流安排：合并短时间内的多次 mutation。
   */
  function scheduleFlush() {
    const now = Date.now();
    if (!firstPendingAt) firstPendingAt = now;

    if (debounceTimer) clearTimeout(debounceTimer);

    const waited = now - firstPendingAt;
    // 等待过久就立即处理，避免一直等
    const delay = waited >= MAX_WAIT_MS ? 0 : DEBOUNCE_MS;

    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      flush();
    }, delay);
  }

  /**
   * 执行待译队列。
   */
  async function flush() {
    if (!observer) return;
    if (flushing) {
      // 正在翻译中，标记有后续任务
      queuedWhileFlushing = true;
      return;
    }
    if (!pendingNodes.size) return;

    flushing = true;
    firstPendingAt = 0;
    const gen = generation;

    try {
      // 取出当前待译节点（限定上限，避免一次翻太多）
      const nodes = [];
      for (const n of pendingNodes) {
        nodes.push(n);
        if (nodes.length >= MAX_NODES_PER_FLUSH) break;
      }
      nodes.forEach((n) => pendingNodes.delete(n));

      // 过滤掉已经翻译过的、已脱离文档的、不可翻译的
      const items = [];
      nodes.forEach((n) => {
        if (!n.isConnected) return;
        if (WTDom.isTranslated(n)) return;
        if (!WTDom.shouldTranslate(n)) return;
        items.push({ node: n, text: (n.nodeValue || '').trim() });
      });

      if (items.length && translateFn && currentConfig) {
        // shouldContinue：翻译期间用户点了还原就返回 false，结果会被丢弃
        const written = await translateFn(items, currentConfig, null, () => gen === generation);
        if (gen !== generation) return;
        if (written > 0 && onNotice) {
          onNotice(`动态内容已补充翻译 ${written} 段`);
        }
      }
    } catch (err) {
      console.warn('[WT] 动态内容翻译失败:', err && err.message);
    } finally {
      flushing = false;
      // 翻译期间又攒下了新内容，继续处理
      if (queuedWhileFlushing) {
        queuedWhileFlushing = false;
        if (pendingNodes.size) scheduleFlush();
      }
    }
  }

  /**
   * 启动动态监听。
   */
  function start(options) {
    generation++;
    translateFn = options.translate;
    currentConfig = options.config;
    onNotice = options.onNotice;
    // 已经在监听时只更新配置，不重复创建 observer
    if (observer) return;

    observer = new MutationObserver(onMutations);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  /**
   * 停止动态监听并清空队列。
   */
  function stop() {
    generation++;
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    pendingNodes.clear();
    firstPendingAt = 0;
    queuedWhileFlushing = false;
    currentConfig = null;
  }

  /**
   * 手动触发一次检查（用于 SPA 路由切换后强制扫描）。
   */
  function rescan() {
    if (!observer) return;
    const found = [];
    collectTextNodes(document.body, found);
    found.forEach((n) => pendingNodes.add(n));
    if (found.length) scheduleFlush();
  }

  /**
   * 当前是否处于监听状态。
   */
  function isWatching() {
    return !!observer;
  }

  /**
   * 待译队列长度（测试用）。
   */
  function pendingCount() {
    return pendingNodes.size;
  }

  root.WTWatcher = {
    start: start,
    stop: stop,
    rescan: rescan,
    isWatching: isWatching,
    pendingCount: pendingCount,
    markOurNode: markOurNode,
    isOurNode: isOurNode,
    collectTextNodes: collectTextNodes,
    DEBOUNCE_MS: DEBOUNCE_MS,
    MAX_NODES_PER_FLUSH: MAX_NODES_PER_FLUSH,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
