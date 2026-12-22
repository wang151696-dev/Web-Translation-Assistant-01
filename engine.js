/**
 * 翻译引擎：OpenAI 兼容接口 + 批量处理
 *
 * 说明：content script 不支持 ES Module，因此这里挂载到 globalThis 供各脚本共用。
 */

(function (root) {
  'use strict';

  /* ---------------------------------------------------------------- *
   * 跨域请求代理（走 background service worker）
   * ---------------------------------------------------------------- */

  /**
   * 当前环境是否可用扩展的 messaging 通道。
   * content script 里有；油猴脚本、普通网页、单元测试里没有。
   */
  function hasExtensionRuntime() {
    try {
      return typeof chrome !== 'undefined'
        && chrome.runtime && chrome.runtime.id
        && typeof chrome.runtime.sendMessage === 'function';
    } catch (e) {
      return false;
    }
  }

  /**
   * 把请求交给 background service worker 执行。
   *
   * 为什么需要：MV3 的 content script 跨域 fetch 受 CORS 约束。
   * 实测 OpenAI 官方 API 的 CDN 在 CORS 预检里不返回
   * Access-Control-Allow-Origin，浏览器直接拦掉实际请求 -> Failed to fetch；
   * 而 service worker 有 host_permissions，同样请求完全正常。
   *
   * 消息通道本身出问题（比如扩展刚重载、SW 还没起来）时，
   * 标记 channelFailure，让调用方回退到直连。
   */
  function sendViaBackgroundOnce(url, options, timeout) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const e = new Error('请求超时（' + timeout + 'ms）');
        e.timeout = true;
        reject(e);
      }, timeout + 3000); // 消息通道比网络多给 3s 余量

      const payload = {
        type: 'WT_HTTP_REQUEST',
        url: url,
        timeoutMs: timeout,
        options: {
          method: options && options.method,
          headers: options && options.headers,
          body: options && options.body,
          credentials: options && options.credentials,
        },
      };

      try {
        chrome.runtime.sendMessage(payload, (resp) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const lastErr = chrome.runtime.lastError;
          if (lastErr) {
            if (root.WTLogger) root.WTLogger.error('后台通道错误', lastErr.message || '(无错误消息)');
            // 通道本身失败（扩展重载 / SW 未就绪）-> 允许回退直连
            const e = new Error(lastErr.message || '后台通道不可用');
            e.channelFailure = true;
            reject(e);
            return;
          }
          if (!resp) {
            if (root.WTLogger) root.WTLogger.error('后台无响应（service worker 可能未运行）');
            const e = new Error('后台无响应');
            e.channelFailure = true;
            reject(e);
            return;
          }
          if (!resp.ok) {
            const e = new Error(resp.error || '后台请求失败');
            if (resp.timeout) e.timeout = true;
            reject(e);
            return;
          }
          resolve(resp);
        });
      } catch (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const e = new Error(err && err.message ? err.message : String(err));
        e.channelFailure = true;
        reject(e);
      }
    });
  }

  /**
   * 发消息给后台。
   * MV3 的 service worker 会被 Chrome 回收，第一次发送偶发失败，
   * 所以 channelFailure 时重试一次（延迟 1s 等 SW 起来）。
   */
  async function sendViaBackground(url, options, timeout) {
    try {
      return await sendViaBackgroundOnce(url, options, timeout);
    } catch (err) {
      if (err && err.channelFailure) {
        console.warn('[WT] 后台通道失败，1s 后重试一次');
        await new Promise((r) => setTimeout(r, 1000));
        return sendViaBackgroundOnce(url, options, timeout);
      }
      throw err;
    }
  }

  /**
   * 把后台返回的原始响应重建成 Response 对象，
   * 这样上层代码（res.json() / res.status / res.headers）完全不用改。
   */
  function rebuildResponse(raw) {
    // 204 / 205 / 304 不允许带 body，否则 new Response 会抛错
    const noBody = raw.status === 204 || raw.status === 205 || raw.status === 304;
    const headers = raw.headers || {};
    try {
      return new Response(noBody ? null : (raw.body || ''), {
        status: raw.status,
        statusText: raw.statusText || '',
        headers: headers,
      });
    } catch (e) {
      // 兜底：极端情况下构造失败就返回一个空响应，不让整条链断掉
      return new Response('', { status: raw.status, statusText: raw.statusText || '' });
    }
  }

  /* ---------------------------------------------------------------- *
   * 后端实现
   * ---------------------------------------------------------------- */

  /**
   * 带重试与指数退避的 fetch。
   *
   * 超时控制：公共端点挂掉时（连接一直挂着不返回）如果不设上限，
   * 单次请求可能耗掉几十秒，重试叠加后用户要等很久。
   * 这里用 AbortController 给每次请求设定超时上限。
   *
   * 两类错误重试策略不同：
   * - 限流（429/503）：响应很快，重试大概率能成，用满 retries 次。
   * - 网络类（超时/连不上）：端点可能整体挂了，重试收益低，
   *   额外只给 1 次重试，让用户尽快看到失败并走降级链。
   *
   * 优先通过 background service worker 发请求（绕开 CORS），
   * 通道不可用时自动回退到直连。
   *
   * @param {string} url
   * @param {object} options fetch 选项
   * @param {number} retries 最大重试次数（总尝试次数 = retries + 1）
   * @param {number} timeoutMs 单次请求超时
   */
  async function fetchWithRetry(url, options, retries, timeoutMs) {
    const max = retries === undefined ? 3 : retries;
    const timeout = timeoutMs === undefined ? 15000 : timeoutMs;
    const maxNetRetries = Math.min(max, 1); // 网络类错误额外重试次数上限
    let useBackground = hasExtensionRuntime();
    let lastErr = null;
    let attempt = 0;
    let netFails = 0;

    while (attempt <= max) {
      attempt++;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        let res;
        if (useBackground) {
          try {
            const raw = await sendViaBackground(url, options, timeout);
            res = rebuildResponse(raw);
          } catch (bgErr) {
            // 通道故障 -> 回退直连（只有一次机会，避免死循环）
            if (bgErr && bgErr.channelFailure) {
              useBackground = false;
              console.warn('[WT] 后台通道不可用，回退到直连 fetch');
              res = await fetch(url, Object.assign({}, options, { signal: controller.signal }));
            } else {
              throw bgErr;
            }
          }
        } else {
          res = await fetch(url, Object.assign({}, options, { signal: controller.signal }));
        }
        clearTimeout(timer);

        if (res.status === 429 || res.status === 503) {
          // 触发限流：读取 Retry-After 或按指数退避
          const retryAfter = parseInt(res.headers.get('Retry-After') || '', 10);
          const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : Math.min(1000 * Math.pow(2, attempt - 1), 8000);
          console.warn('[WT] 接口限流 (' + res.status + ')，' + waitMs + 'ms 后重试 (' + attempt + '/' + (max + 1) + ')');
          const e = new Error('HTTP ' + res.status);
          e.status = res.status;          // 保留状态码，便于上层给出可读提示
          e.retriable = true;
          lastErr = e;
          if (attempt <= max) {
            await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }
          throw e;
        }
        return res;
      } catch (err) {
        clearTimeout(timer);
        // 网络层错误（Failed to fetch）或超时（AbortError / 后台返回的 timeout）都值得重试
        const isAbort = err && (err.name === 'AbortError' || err.timeout);
        let e = err;
        if (isAbort && !e.timeout) {
          // 注意：fetch 被 abort 时抛出的是 DOMException，
          // 它的 message 是只读 getter，直接赋值会抛 TypeError。
          // 这里换成一个普通 Error 承载可读提示。
          // （走后台通道时 err.timeout 已为 true、提示语也已就位，不再重复包装）
          e = new Error('请求超时（' + timeout + 'ms）');
          e.timeout = true;
          e.cause = err;
        }
        lastErr = e;

        // 限流类错误已在上面用满次数才抛出，直接往上抛
        if (e.retriable) throw e;

        netFails++;
        if (netFails <= maxNetRetries && attempt < max + 1) {
          const waitMs = Math.min(1000 * Math.pow(2, attempt - 1), 8000);
          console.warn('[WT] 请求失败：' + (e.message || e) + '，' + waitMs + 'ms 后重试');
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        throw e;
      }
    }
    throw lastErr || new Error('请求失败');
  }

  /**
   * 基于页面文本启发式检测源语言，供不支持 auto 的后端使用。
   */
  function detectSourceLang(sampleText) {
    const text = String(sampleText || '');
    if (!text) return 'en';
    if (/[\u3040-\u30ff]/.test(text)) return 'ja';
    if (/[\uac00-\ud7af]/.test(text)) return 'ko';
    if (/[\u4e00-\u9fff]/.test(text)) return 'zh-CN';
    if (/[\u0400-\u04ff]/.test(text)) return 'ru';
    if (/[\u0600-\u06ff]/.test(text)) return 'ar';
    return 'en';
  }

  /** HTTP 状态码 -> 用户看得懂的提示 */
  function statusHint(status) {
    if (status === 401) return '（API Key 无效或未填写）';
    if (status === 402) return '（账户余额不足）';
    if (status === 429) return '（触发限流，请稍后重试）';
    if (status === 503) return '（服务暂不可用）';
    return '';
  }

  /**
   * 判断服务端报错是不是「这个模型压根没法用 /chat/completions 驱动」。
   *
   * 实测（阿里云百炼 / 千问 MaaS）有三种形态，都表现为整页翻译直接挂掉：
   * - qwen-mt-* 这类专用翻译模型，只部署在部分端点上。端点没部署时报
   *   400 "url error, please check url"（虽然 /models 里列着它）。
   * - qwen3-livetranslate-flash 这类实时模型，走 /chat/completions 报
   *   400 "The input translation_options is not supported."，
   *   即使带上 translation_options 也只是把原文原样吐回来，等于没翻。
   * - 模型名写错，或该端点没有这个模型 -> 404 "Model not exist."。
   *
   * 注意 404 不能一律当成模型问题：API 地址写错（比如漏了 /v1）也会回 404，
   * 那种情况下提示用户换模型就是误导。所以 404 只在服务端明说模型不存在时才算。
   */
  function isUnusableModelError(status, detail, errCode) {
    if (status !== 400 && status !== 404) return false;
    const d = String(detail || '');
    if (errCode === 'model_not_found' || d.indexOf('Model not exist') !== -1) return true;
    if (status !== 400) return false;
    return d.indexOf('url error') !== -1 || d.indexOf('translation_options') !== -1;
  }

  /* ---------------------------------------------------------------- *
   * 术语表
   * ---------------------------------------------------------------- */

  /**
   * 解析术语表。接受两种形态：
   *   - 字符串：每行一条，支持 `=>` `->` `=` `,` `：` 制表符 分隔
   *   - 数组：[{ source, target }]
   */
  function parseGlossary(raw) {
    if (!raw) return [];
    const list = [];

    const push = (source, target) => {
      const s = String(source || '').trim();
      const t = String(target == null ? '' : target).trim();
      if (s) list.push({ source: s, target: t || s });
    };

    if (Array.isArray(raw)) {
      raw.forEach((item) => {
        if (typeof item === 'string') {
          const parts = splitGlossaryLine(item);
          if (parts) push(parts[0], parts[1]);
        } else if (item && typeof item === 'object') {
          push(item.source != null ? item.source : item.from, item.target != null ? item.target : item.to);
        }
      });
      return list;
    }

    String(raw)
      .split(/\r?\n/)
      .forEach((line) => {
        const parts = splitGlossaryLine(line);
        if (parts) push(parts[0], parts[1]);
      });
    return list;
  }

  /** 单行拆分：兼容多种分隔符 */
  function splitGlossaryLine(line) {
    const text = String(line || '').trim();
    if (!text || text.startsWith('#')) return null;
    const m = text.match(/^(.+?)\s*(?:=>|->|=|:|：|,|，|\t)\s*(.*)$/);
    if (!m) return null;
    return [m[1], m[2]];
  }

  /**
   * 把术语表注入 prompt（LLM 后端专用，效果最好）。
   * 模型能直接理解「必须用这个译法」的指令，且能处理中文词形变化。
   */
  function buildGlossaryPrompt(glossary, target) {
    if (!glossary || !glossary.length) return '';
    const lines = glossary
      .map((g) => `- ${g.source} => ${g.target}`)
      .join('\n');
    return (
      '\n\n术语表（下列词汇必须严格使用指定译法，不要自行改译；' +
      '若译法与目标语言（' + target + '）的常见表达冲突，仍以本表为准）：\n' +
      lines +
      '\n未在表中出现的词汇按常规翻译。'
    );
  }

  /**
   * OpenAI 兼容接口（DeepSeek / 通义 / 本地 vLLM / Ollama 均可）。
   *
   * 关键处理：
   * - max_tokens 必设：否则长批次会被服务端截断（finish_reason='length'），
   *   编号解析数量对不上 -> 回退顺序匹配 -> 译文整体错位。
   * - 截断时自动二分批次重试，保证每段都能拿到完整译文。
   * - 解析服务端 error.message，给出用户看得懂的提示。
   */
  async function translateByOpenAI(segments, opts) {
    try {
      return await openAIRound(segments, opts);
    } catch (err) {
      // 输出被截断且还能再分 -> 二分后重试
      if (err && err.lengthExceeded && segments.length > 1) {
        console.warn('[WT] LLM 输出被截断，自动二分批次重试', segments.length);
        const mid = Math.ceil(segments.length / 2);
        const head = await translateByOpenAI(segments.slice(0, mid), opts);
        const tail = await translateByOpenAI(segments.slice(mid), opts);
        return head.concat(tail);
      }
      throw err;
    }
  }

  /**
   * 千问 MaaS 上带 -realtime 后缀的实时模型（如 qwen3.8-livetranslate-flash-realtime）
   * 必须走 Realtime(WebSocket) 接口；走 /chat/completions 时服务端受理请求、
   * 返回 HTTP 200 但只有 {"status_name":"Success"}，没有 choices，
   * 上层只能看到「LLM 接口返回结构异常」。这里识别出这种空壳应答，
   * 自动换成同平台可用的对话模型重试一次。
   */
  const FALLBACK_MODEL = 'qwen3.8-flash';

  /**
   * 已确认没法用 /chat/completions 驱动的模型名。
   * 一次整页翻译要打好几十批，不能每批都先白打一个注定失败的请求再回退，
   * 所以认出来之后就记住，后续批次直接走兜底模型。
   */
  let unusableModel = null;

  /** 单轮 LLM 翻译请求 */
  async function openAIRound(segments, { source, target, apiKey, baseUrl, model, maxTokens, glossary, timeoutMs }) {
    if (!apiKey) {
      throw new Error('未配置 API Key：请点扩展图标，在弹窗的「API Key」框里填入密钥');
    }
    // 同一次翻译里已经认过这个模型不行，别再撞一次
    if (unusableModel && model === unusableModel) {
      model = FALLBACK_MODEL;
    }
    const url = String(baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '') + '/chat/completions';

    // 原文若含换行会破坏「一行一段」的约定，先压成空格
    const numbered = segments.map((s, i) => `[${i}] ${String(s).replace(/\s*\n\s*/g, ' ')}`).join('\n');
    const prompt =
      '你是专业网页翻译引擎。把下面编号的片段翻译成 ' + target + '。\n' +
      '要求：\n' +
      '1. 严格保留每行的编号前缀 [n]，每行只输出一行译文\n' +
      '2. 不要合并或拆分片段，不要添加解释、不要输出编号以外的标记\n' +
      '3. 保持专有名词、代码、链接原样不译\n' +
      buildGlossaryPrompt(glossary, target) +
      '\n\n' +
      numbered;

    const body = {
      model: model || 'gpt-4o-mini',
      temperature: 0,
      messages: [{ role: 'user', content: prompt }],
    };
    // DeepSeek 等接口默认 max_tokens 偏低，必须显式指定
    if (maxTokens) body.max_tokens = maxTokens;

    const start = Date.now();
    let res;
    try {
      res = await fetchWithRetry(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
          body: JSON.stringify(body),
        },
        2,
        timeoutMs || 60000
      );
    } catch (netErr) {
      if (root.WTLogger) root.WTLogger.error('LLM 请求失败',
        (Date.now() - start) + 'ms：' + (netErr && netErr.message ? netErr.message : netErr));
      // fetchWithRetry 重试耗尽后抛出，状态码可能已带在 err.status 上
      if (netErr && netErr.status) {
        throw new Error('LLM 接口 HTTP ' + netErr.status + statusHint(netErr.status));
      }
      throw new Error('LLM 接口请求失败：' + (netErr && netErr.message ? netErr.message : netErr));
    }
    if (root.WTLogger) root.WTLogger.log('LLM 请求完成',
      { 耗时: (Date.now() - start) + 'ms', 状态: res.status, 批次: segments.length + ' 段' });

    if (!res.ok) {
      let detail = '';
      let errCode = '';
      try {
        const errData = await res.json();
        detail = (errData && errData.error && errData.error.message) || '';
        errCode = (errData && errData.error && errData.error.code) || '';
      } catch (e) { /* 响应体非 JSON */ }

      // 配了个没法用 /chat/completions 驱动的模型：换通用对话模型重试一次，
      // 不要让整页翻译直接挂掉。跟下面实时模型的空壳应答走同一套兜底。
      if (isUnusableModelError(res.status, detail, errCode) && model && model !== FALLBACK_MODEL) {
        unusableModel = model; // 后续批次直接走兜底，别每批都白撞一次
        const note = '模型 ' + model + ' 无法通过 /chat/completions 调用（'
          + (detail || ('HTTP ' + res.status)) + '），自动改用 ' + FALLBACK_MODEL + ' 重试';
        console.warn('[WT] ' + note);
        if (root.WTLogger) root.WTLogger.warn(note);
        return openAIRound(segments, {
          source: source, target: target, apiKey: apiKey, baseUrl: baseUrl,
          model: FALLBACK_MODEL, maxTokens: maxTokens, glossary: glossary, timeoutMs: timeoutMs,
        });
      }

      // 兜底模型自己也不行：给出能照着改的提示，别把服务端原话甩给用户
      if (isUnusableModelError(res.status, detail, errCode)) {
        throw new Error('模型 ' + model + ' 在这个 API 地址上没法翻译（'
          + (detail || ('HTTP ' + res.status)) + '）。请点扩展图标，在「模型」里换成通用对话模型，例如 '
          + FALLBACK_MODEL + ' 或 qwen-plus');
      }

      throw new Error('LLM 接口 HTTP ' + res.status + statusHint(res.status) + (detail ? '：' + detail : ''));
    }

    const data = await res.json();
    const choice = data && data.choices && data.choices[0];
    if (!choice) {
      // 实时(realtime)模型不支持 /chat/completions：换通用对话模型重试一次。
      // 兜底判断依据是「HTTP 200 但只有 status_name/status_message 没有 choices」，
      // 这个应答形态只有这类平台会出现，不影响其它 OpenAI 兼容后端。
      if (data && (data.status_name || data.status_message)) {
        if (model && model !== FALLBACK_MODEL) {
          const note = '模型 ' + model + ' 是实时模型，/chat/completions 不返回译文，自动改用 ' + FALLBACK_MODEL + ' 重试';
          console.warn('[WT] ' + note);
          if (root.WTLogger) root.WTLogger.warn(note);
          return openAIRound(segments, {
            source: source, target: target, apiKey: apiKey, baseUrl: baseUrl,
            model: FALLBACK_MODEL, maxTokens: maxTokens, glossary: glossary, timeoutMs: timeoutMs,
          });
        }
        throw new Error('模型 ' + model + ' 是实时(realtime)模型，只能通过 Realtime 接口调用，'
          + '请在扩展弹窗里把模型换成 ' + FALLBACK_MODEL + ' 等支持 /chat/completions 的模型');
      }
      throw new Error('LLM 接口返回结构异常：' + JSON.stringify(data).slice(0, 200));
    }

    // 输出被截断 -> 标记出来，交给上层二分重试
    if (choice.finish_reason === 'length') {
      const e = new Error('LLM 输出被截断');
      e.lengthExceeded = true;
      throw e;
    }

    const content = (choice.message && choice.message.content) || '';

    // 模型偶尔会套 markdown 围栏，先过滤掉围栏行，避免污染编号解析
    const lines = content.split('\n').filter((l) => !/^\s*(```|~~~)/.test(l));

    const map = new Map();
    lines.forEach((line) => {
      const m = line.match(/^\s*\[(\d+)\]\s*(.*)$/);
      if (m) map.set(Number(m[1]), m[2]);
    });
    // 编号解析失败时回退为纯文本顺序匹配
    if (map.size !== segments.length) {
      console.warn('[WT] LLM 编号解析数量不符，回退顺序匹配', map.size, segments.length);
      const texts = lines
        .map((l) => l.replace(/^\s*\[\d+\]\s*/, '').trim())
        .filter(Boolean);
      return segments.map((_, i) => texts[i] || '');
    }
    return segments.map((_, i) => map.get(i) || '');
  }

  /* ---------------------------------------------------------------- *
   * 统一调度
   * ---------------------------------------------------------------- */

  /**
   * 调用 OpenAI 兼容接口翻译。
   *
   * @returns {Promise<string[]>} 与 segments 等长的译文数组
   */
  async function translateAll(segments, config) {
    const opts = config || {};
    const target = opts.target;

    // 源语言：显式指定就用指定的；auto 则用页面文本启发式检测
    let source = opts.source;
    if (!source || source === 'auto') {
      const sample = (opts.sampleText || segments.slice(0, 5).join(' ')).slice(0, 2000);
      source = detectSourceLang(sample);
    }

    const glossary = parseGlossary(opts.glossary);

    // 单次请求超时上限（毫秒）。接口挂死时必须有上限，
    // 否则一次请求能拖住几十秒，重试叠加后用户干等。
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : undefined;

    return translateByOpenAI(segments, {
      source,
      target,
      apiKey: opts.apiKey,
      baseUrl: opts.baseUrl,
      model: opts.model,
      maxTokens: opts.maxTokens,
      glossary: glossary,
      timeoutMs: timeoutMs,
    });
  }

  /** 把长列表按批次切分，控制单次请求体积。 */
  function chunk(items, size) {
    const out = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
  }

  root.WTEngine = {
    translateAll: translateAll,
    chunk: chunk,
    fetchWithRetry: fetchWithRetry,
    detectSourceLang: detectSourceLang,
    parseGlossary: parseGlossary,
    buildGlossaryPrompt: buildGlossaryPrompt,
    translateByOpenAI: translateByOpenAI,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
