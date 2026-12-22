/**
 * Popup 逻辑：配置读写 + 向当前标签页发指令
 */

const STORAGE_KEY = 'wt_config';

const DEFAULTS = {
  targetLang: 'zh-CN',
  sourceLang: 'auto',
  backend: 'openai',
  apiKey: '',
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  maxTokens: 4096,
  timeoutMs: 15000,
  glossary: '',
};

/** 常用服务预设，一键填充地址与模型 */
const PRESETS = {
  presetDeepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  presetSilicon: { baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-7B-Instruct' },
  presetOllama: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:3b' },
  presetOpenAI: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  // 千问 MaaS 的实时模型（-realtime 后缀）只能走 Realtime 接口，
  // 这里固定填走 /chat/completions 的通用模型
  presetQwenMaas: { baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1', model: 'qwen3.8-flash' },
};

const $ = (id) => document.getElementById(id);

async function load() {
  const stored = await chrome.storage.sync.get(STORAGE_KEY);
  const cfg = Object.assign({}, DEFAULTS, stored[STORAGE_KEY] || {});
  $('targetLang').value = cfg.targetLang;
  $('baseUrl').value = cfg.baseUrl;
  $('model').value = cfg.model;
  $('apiKey').value = cfg.apiKey;
  $('maxTokens').value = cfg.maxTokens || DEFAULTS.maxTokens;
  $('timeoutMs').value = cfg.timeoutMs || DEFAULTS.timeoutMs;
  $('glossary').value = cfg.glossary || '';
  renderLog();
}

async function save() {
  const cfg = {
    targetLang: $('targetLang').value,
    sourceLang: 'auto',
    backend: 'openai',
    apiKey: $('apiKey').value.trim(),
    baseUrl: $('baseUrl').value.trim(),
    model: $('model').value.trim(),
    maxTokens: parseInt($('maxTokens').value, 10) || DEFAULTS.maxTokens,
    timeoutMs: parseInt($('timeoutMs').value, 10) || DEFAULTS.timeoutMs,
    glossary: $('glossary').value,
  };
  await chrome.storage.sync.set({ [STORAGE_KEY]: cfg });
  WTLogger.log('保存配置', { targetLang: cfg.targetLang, baseUrl: cfg.baseUrl, model: cfg.model });
  $('status').textContent = '配置已保存';
  $('status').classList.remove('err');
}

/**
 * 向后台发送动作指令，并等待真实结果。
 * 成功才关闭弹窗；失败时显示错误并留在弹窗里让用户看。
 */
async function send(action) {
  WTLogger.log('发送指令', action);
  $('status').textContent = '正在执行…';
  $('status').classList.remove('err');

  try {
    const resp = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'WT_POPUP_ACTION', action }, (r) => {
        // 即使有 lastError，r 也可能是我们自己返回的 {ok:false}
        const lastErr = chrome.runtime.lastError;
        if (lastErr && (!r || r.ok !== false)) {
          resolve({ ok: false, error: lastErr.message || '后台无响应' });
        } else {
          resolve(r || { ok: false, error: '后台无响应' });
        }
      });
    });

    if (resp && resp.ok) {
      // 正常完成，关闭弹窗
      window.close();
    } else {
      const msg = (resp && resp.error) ? resp.error : '执行失败';
      $('status').textContent = msg;
      $('status').classList.add('err');
      WTLogger.error('指令执行失败', msg);
    }
  } catch (e) {
    $('status').textContent = '通信异常：' + (e && e.message ? e.message : e);
    $('status').classList.add('err');
    WTLogger.error('发送指令异常', e);
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

/** 渲染运行日志（后台 / 网页 / 弹窗三边合并） */
async function renderLog() {
  const box = $('logBox');
  if (!box) return;
  let entries;
  try {
    entries = await WTLogger.get();
  } catch (e) {
    box.innerHTML = '<div class="err">日志读取失败</div>';
    return;
  }
  if (!entries.length) {
    box.innerHTML = '<div class="meta">暂无日志</div>';
    return;
  }
  box.innerHTML = entries.slice(-60).map((e) => {
    const cls = e.level === 'error' ? 'err' : e.level === 'warn' ? 'warn' : '';
    const data = e.data ? ' ' + escapeHtml(e.data) : '';
    return '<div class="' + cls + '">[' + escapeHtml(e.t) + '][' + escapeHtml(e.scope) + '] ' +
      escapeHtml(e.message) + data + '</div>';
  }).join('');
  box.scrollTop = box.scrollHeight;
}

$('targetLang').addEventListener('change', save);
$('baseUrl').addEventListener('change', save);
$('model').addEventListener('change', save);
$('apiKey').addEventListener('change', save);
$('maxTokens').addEventListener('change', save);
$('timeoutMs').addEventListener('change', save);
$('glossary').addEventListener('change', save);

// 预设快捷填充
Object.keys(PRESETS).forEach((id) => {
  const el = $(id);
  if (!el) return;
  el.addEventListener('click', (e) => {
    e.preventDefault();
    const p = PRESETS[id];
    $('baseUrl').value = p.baseUrl;
    $('model').value = p.model;
    save();
  });
});

$('btnTranslate').addEventListener('click', () => {
  save().then(() => send('WT_TRANSLATE_PAGE'));
});
$('btnRevert').addEventListener('click', () => send('WT_REVERT_PAGE'));

/* ---------------- 日志操作 ---------------- */
$('btnRefreshLog').addEventListener('click', renderLog);

$('btnCopyLog').addEventListener('click', async () => {
  const entries = await WTLogger.get();
  const text = entries.map((e) =>
    '[' + e.t + '][' + e.scope + '][' + e.level + '] ' + e.message + (e.data ? ' ' + e.data : '')
  ).join('\n');
  try {
    await navigator.clipboard.writeText(text);
    $('status').textContent = '日志已复制到剪贴板';
    $('status').classList.remove('err');
  } catch (e) {
    $('status').textContent = '复制失败：' + (e && e.message ? e.message : e);
    $('status').classList.add('err');
  }
});

$('btnClearLog').addEventListener('click', async () => {
  await WTLogger.clear();
  await renderLog();
  $('status').textContent = '日志已清空';
  $('status').classList.remove('err');
});

/* ---------------- 配置导出 / 导入 ---------------- */

/**
 * 导出当前配置为 JSON 文件。
 * 这是换机 / 重装系统时唯一可靠的方式：
 * chrome.storage.sync 虽然会跟着 Google 账号同步，
 * 但同步有配额和停用条款，API Key 丢了就得重新申请。
 */
async function exportConfig() {
  const stored = await chrome.storage.sync.get(STORAGE_KEY);
  const cfg = Object.assign({}, DEFAULTS, stored[STORAGE_KEY] || {});
  const payload = {
    _type: 'web-translator-config',
    _version: 1,
    _exportedAt: new Date().toISOString(),
    config: cfg,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const stamp = new Date().toISOString().slice(0, 10);
  const a = document.createElement('a');
  a.href = url;
  a.download = `web-translator-config-${stamp}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  $('status').textContent = '配置已导出到下载目录';
  $('status').classList.remove('err');
}

/** 从 JSON 文件导入配置 */
async function importConfig(file) {
  let payload;
  try {
    payload = JSON.parse(await file.text());
  } catch (e) {
    $('status').textContent = '导入失败：文件不是合法 JSON';
    $('status').classList.add('err');
    return;
  }
  const incoming = payload && payload.config ? payload.config : payload;
  if (!incoming || typeof incoming !== 'object') {
    $('status').textContent = '导入失败：文件格式不认识';
    $('status').classList.add('err');
    return;
  }
  // 只接受认识的字段，避免脏数据进 storage
  const allowed = ['targetLang', 'sourceLang', 'backend', 'apiKey', 'baseUrl', 'model',
    'maxTokens', 'timeoutMs', 'glossary'];
  const clean = {};
  for (const k of allowed) {
    if (incoming[k] !== undefined) clean[k] = incoming[k];
  }
  await chrome.storage.sync.set({ [STORAGE_KEY]: Object.assign({}, DEFAULTS, clean) });
  await load();
  $('status').textContent = '配置已导入';
  $('status').classList.remove('err');
}

$('btnExport').addEventListener('click', () => {
  exportConfig().catch((e) => {
    $('status').textContent = '导出失败：' + (e && e.message ? e.message : e);
    $('status').classList.add('err');
  });
});
$('btnImport').addEventListener('click', () => $('fileImport').click());
$('fileImport').addEventListener('change', (e) => {
  const f = e.target.files && e.target.files[0];
  if (f) importConfig(f);
  e.target.value = '';
});

load();
