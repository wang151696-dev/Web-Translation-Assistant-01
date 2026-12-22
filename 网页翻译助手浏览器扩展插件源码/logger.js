/**
 * 统一日志模块
 *
 * 三个上下文（background / content / popup）共用：
 *   - 各自维护内存缓冲
 *   - 写入时合并进 chrome.storage.local，弹窗里可查看
 *
 * 用法：
 *   WTLogger.log('消息', 可选数据);
 *   WTLogger.warn('消息', 可选数据);
 *   WTLogger.error('消息', 可选数据);
 *   const entries = await WTLogger.get();
 *   WTLogger.clear();
 */
(function (root) {
  'use strict';

  var MAX_ENTRIES = 300;
  var STORAGE_KEY = 'wt_logs';

  /** 判断当前运行环境 */
  function detectScope() {
    try {
      // service worker 没有 document
      if (typeof document === 'undefined') return 'background';
    } catch (e) { /* 忽略 */ }
    try {
      if (typeof location !== 'undefined' && location.pathname && location.pathname.indexOf('popup') !== -1) return 'popup';
    } catch (e) { /* 忽略 */ }
    return 'content';
  }

  var SCOPE = detectScope();
  var buffer = [];
  var timer = null;

  function timestamp() {
    var d = new Date();
    function p(n) { return String(n).length < 2 ? '0' + n : String(n); }
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function safe(v) {
    if (v === undefined) return '';
    try {
      if (typeof v === 'string') return v;
      return JSON.stringify(v);
    } catch (e) {
      return String(v);
    }
  }

  function add(level, message, data) {
    var entry = {
      t: timestamp(),
      level: level,
      scope: SCOPE,
      message: String(message),
      data: safe(data),
    };
    buffer.push(entry);
    if (buffer.length > MAX_ENTRIES) buffer.shift();
    schedulePersist();

    var fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    fn('[WT][' + SCOPE + '] ' + message, data === undefined ? '' : data);
  }

  function schedulePersist() {
    if (timer) return;
    timer = setTimeout(function () {
      timer = null;
      persist();
    }, 300);
  }

  function persist() {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;
      chrome.storage.local.get(STORAGE_KEY, function (stored) {
        var existing = stored && Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : [];
        var merged = existing.concat(buffer);
        // 去重（同上下文同时间同消息），保留最近 MAX_ENTRIES 条
        var seen = {};
        var result = [];
        for (var i = merged.length - 1; i >= 0; i--) {
          var e = merged[i];
          var key = e.scope + '|' + e.t + '|' + e.message;
          if (seen[key]) continue;
          seen[key] = true;
          result.unshift(e);
          if (result.length >= MAX_ENTRIES) break;
        }
        buffer.length = 0;
        chrome.storage.local.set({ [STORAGE_KEY]: result }, function () {
          void chrome.runtime && chrome.runtime.lastError;
        });
      });
    } catch (e) { /* 存储不可用时静默失败，不影响主流程 */ }
  }

  function get() {
    return new Promise(function (resolve) {
      try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
          chrome.storage.local.get(STORAGE_KEY, function (stored) {
            var history = stored && Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : [];
            resolve(history.concat(buffer));
          });
          return;
        }
      } catch (e) { /* 忽略 */ }
      resolve(buffer.slice());
    });
  }

  function clear() {
    buffer.length = 0;
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.remove(STORAGE_KEY);
      }
    } catch (e) { /* 忽略 */ }
  }

  root.WTLogger = {
    log: function (m, d) { add('log', m, d); },
    warn: function (m, d) { add('warn', m, d); },
    error: function (m, d) { add('error', m, d); },
    get: get,
    clear: clear,
    scope: SCOPE,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
