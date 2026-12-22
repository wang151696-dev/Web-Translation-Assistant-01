# 网页翻译助手

Chrome Manifest V3 浏览器扩展：整页网页翻译，支持 DeepSeek、OpenAI、硅基流动、Ollama、千问 MaaS 等任意 OpenAI 兼容接口。

原文保留、译文以双语形式插入原文下方，支持一键还原；SPA 路由切换、无限滚动、异步加载的新内容会自动补翻。纯原生 JavaScript，无构建步骤、无依赖。

## 功能

- **整页双语翻译**：原文不动，译文以蓝色小字插在原文下方，可一键还原
- **任意 OpenAI 兼容接口**：内置 DeepSeek / 硅基流动 / Ollama 本地 / OpenAI / 千问 MaaS 五个预设
- **动态内容跟进**：MutationObserver 监听新增内容自动补翻；SPA 路由切换自动重扫
- **术语表**：每行一条，直接写进 prompt 约束专有名词译法
- **快捷键与右键菜单**：`Alt+T` 切换翻译 / 还原；右键「翻译此页面」
- **配置导出 / 导入**：一个 JSON 文件备份 API Key、术语表、接口地址
- **弹窗内运行日志**：background / content / popup 三端日志合并展示，方便排查
- **失败兜底**：后台跨域代理（绕开 CORS）、content script 动态注入兜底、限流退避重试、输出截断自动二分批次

## 安装

1. 克隆或下载本仓库到固定位置（不要每次新建文件夹）
2. 打开 Chrome 的 `chrome://extensions/`
3. 打开右上角「开发者模式」
4. 点击「加载已解压的扩展程序」，选择本仓库目录
5. 点扩展图标，填入 API Key，选择模型，点击「翻译页面」

## 使用

- **弹窗**：目标语言、API 地址、模型、API Key、单次最大输出 tokens、单次请求超时、术语表
- **快捷键**：`Alt+T` 翻译 / 还原当前页面
- **右键菜单**：页面任意位置右键 →「翻译此页面」
- **术语表格式**：每行一条，支持 `=>`、`->`、`=`、`:`、`,`、制表符分隔，例如：

  ```
  React => React
  AWS => 亚马逊云科技
  prompt => 提示词
  ```

- **长文建议**：用本地 Ollama 等慢模型时，把「单次请求超时」调到 60000 以上

## 项目结构

| 文件 | 说明 |
| --- | --- |
| `manifest.json` | MV3 清单：权限、content scripts 注入顺序、快捷键 |
| `background.js` | Service Worker：指令转发、content script 动态注入兜底、跨域请求代理、右键菜单 |
| `content.js` | 主流程编排：翻译 / 还原 / 切换、状态条、SPA 路由检测 |
| `engine.js` | 翻译引擎：OpenAI 兼容调用、批量编号解析、重试退避、术语表 |
| `dom-utils.js` | DOM 文本提取、译文插入与还原 |
| `watcher.js` | 动态内容监听（MutationObserver，防自触发 / 防重复 / 节流合并） |
| `logger.js` | 三端统一日志，写入 `chrome.storage.local` |
| `popup.html` / `popup.js` | 弹窗界面：配置读写、导入导出、日志面板 |

## 工作原理

```
Popup ──指令──▶ Background Service Worker ──转发 / 动态注入──▶ Content Script
                      ▲                                            │
                      └──────────── WT_HTTP_REQUEST ───────────────┘
                                      │
                                      ▼
                              OpenAI 兼容 API
```

- 每批 5 段文本，编号 `[0] … [1] …` 发送，模型按编号返回译文
- 请求优先走 background 代理（Service Worker 有 host 权限，不受 CORS 限制），通道不可用时回退直连
- 输出被截断（`finish_reason === 'length'`）时自动二分批次重试

## 隐私说明

- API Key 保存在 `chrome.storage.sync`，仅随浏览器账号同步；导出的配置 JSON 含明文 Key，请勿分享
- 扩展需要 `<all_urls>` 权限，用于在任意页面注入脚本及后台代理 API 请求
- 代理请求显式 `credentials: 'omit'`，不会携带浏览器 Cookie

## 更新记录

见 [FIXES.md](FIXES.md)。
