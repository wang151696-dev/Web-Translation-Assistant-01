/**
 * DOM 文本提取与回填
 *
 * 关键点：
 * 1. 只处理元素节点的直接文本子节点，避免破坏标签结构
 * 2. 跳过 code/pre/script/style 等不该翻译的标签
 * 3. 翻译结果用独立 span 插入，原文保持不变，支持一键还原
 * 4. 用 data-wt-translated 标记已处理节点，重复调用不重复翻译
 *
 * 说明：content script 不支持 ES Module，因此挂载到 globalThis。
 */

(function (root) {
  'use strict';

  /** 不参与翻译的标签 */
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'CODE', 'PRE', 'KBD', 'SAMP',
    'VAR', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'SVG', 'CANVAS',
    'IFRAME', 'AUDIO', 'VIDEO', 'MATH', 'TEMPLATE',
  ]);

  /** 站点常用的「不翻译」标记 */
  const SKIP_SELECTORS = [
    '[translate="no"]',
    '.notranslate',
    '[contenteditable="true"]',
    '[data-notranslate]',
  ].join(',');

  /** 少于该长度的文本不翻译（多为按钮、数字、符号） */
  const MIN_LENGTH = 2;

  /** 单段最大字符数，超长文本单独处理，避免接口报错 */
  const MAX_LENGTH = 2000;

  /**
   * 已翻译过的文本节点。
   *
   * 译文是「插在原文旁边」而不是替换原文，所以原文节点一直留在 DOM 里。
   * 动态内容监听重新扫描时必须跳过它们，否则同一段会被反复翻译、
   * 译文会越堆越多。
   *
   * 用 Set 而非 WeakSet：还原时需要能遍历清除标记，让同一批文本可以重新翻译。
   * 页面节点数量有限，内存开销可接受；节点被移除后其引用随 Set 增长，
   * 但页面重载即释放。
   */
  const TRANSLATED_NODES = new Set();

  /** 标记某个文本节点已翻译 */
  function markTranslated(node) {
    if (node) TRANSLATED_NODES.add(node);
  }

  /** 某个文本节点是否已翻译 */
  function isTranslated(node) {
    return !!node && TRANSLATED_NODES.has(node);
  }

  /** 清除所有已翻译标记（还原页面时调用） */
  function clearTranslated() {
    const n = TRANSLATED_NODES.size;
    TRANSLATED_NODES.clear();
    return n;
  }

  /** 判断一个文本节点是否应该被翻译。 */
  function shouldTranslate(node) {
    if (!node || node.nodeType !== Node.TEXT_NODE) return false;

    const parent = node.parentElement;
    if (!parent) return false;
    if (SKIP_TAGS.has(parent.tagName)) return false;

    const text = (node.nodeValue || '').trim();
    if (!text || text.length < MIN_LENGTH) return false;
    // 纯标点 / 符号不翻
    if (!/[\p{L}\p{N}]/u.test(text)) return false;
    // 超长文本单独处理，不进批量
    if (text.length > MAX_LENGTH) return false;
    // 已经翻译过，跳过（防止重复翻译、译文堆叠）
    if (TRANSLATED_NODES.has(node)) return false;
    // 命中不翻译标记
    if (parent.closest(SKIP_SELECTORS)) return false;
    // 已经在译文节点里，跳过
    if (parent.closest('[data-wt-translated]')) return false;

    return true;
  }

  /**
   * 提取页面上所有待翻译的文本节点。
   * @returns {Array<{node: Text, text: string}>}
   */
  function extractTextNodes(scope) {
    const root = scope || document.body;
    if (!root) return [];

    const nodes = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        return shouldTranslate(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });

    let current;
    while ((current = walker.nextNode())) {
      const text = (current.nodeValue || '').trim();
      nodes.push({ node: current, text: text });
    }
    return nodes;
  }

  /**
   * 把译文写回页面。采用「原文保留 + 下方插入译文」的双语模式。
   *
   * @param {Array<{node: Text, text: string}>} items
   * @param {string[]} translations 与 items 等长且顺序对应
   * @param {string} [lang] 译文语言（BCP47），写入 span 的 lang 属性
   * @returns {number} 实际写入的段落数
   */
  function applyTranslations(items, translations, lang) {
    if (!items || !translations) return 0;
    if (items.length !== translations.length) {
      console.warn('[WT] 译文数量与文本节点数量不匹配，已中止写入', items.length, translations.length);
      return 0;
    }

    let count = 0;
    items.forEach(function (item, index) {
      const translation = translations[index];
      if (!translation || !translation.trim()) return;

      const node = item.node;
      const parent = node.parentElement;
      if (!parent) return;
      // 节点已脱离文档（页面重新渲染过）则跳过
      if (!node.isConnected) return;

      const span = document.createElement('span');
      span.className = 'wt-translated';
      span.setAttribute('data-wt-translated', '1');
      span.setAttribute('lang', lang || 'zh-CN');
      span.textContent = translation;

      // 紧跟原文插入，实现「原文在上、译文在下」
      node.parentNode.insertBefore(span, node.nextSibling);

      // 标记原文节点已翻译，避免动态监听重复翻译同一段
      TRANSLATED_NODES.add(node);

      // 通知监听器：这是我们插入的节点，别当成新内容
      if (root.WTWatcher && root.WTWatcher.markOurNode) {
        root.WTWatcher.markOurNode(span);
      }

      count++;
    });

    return count;
  }

  /** 移除所有译文节点，恢复原文。 */
  function revertTranslations() {
    const spans = document.querySelectorAll('[data-wt-translated]');
    const count = spans.length;
    spans.forEach(function (el) {
      el.remove();
    });
    // 清除已翻译标记，这样重新翻译时同一批文本还能再被处理
    clearTranslated();
    return count;
  }

  root.WTDom = {
    extractTextNodes: extractTextNodes,
    applyTranslations: applyTranslations,
    revertTranslations: revertTranslations,
    markTranslated: markTranslated,
    isTranslated: isTranslated,
    clearTranslated: clearTranslated,
    shouldTranslate: shouldTranslate,
    MIN_LENGTH: MIN_LENGTH,
    MAX_LENGTH: MAX_LENGTH,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
