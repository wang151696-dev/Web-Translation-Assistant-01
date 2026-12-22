# 网页翻译助手扩展修复说明

## 问题现象
扩展“时好时坏”：
- 有时点“翻译页面”没反应
- 有时弹窗直接关闭，什么都不发生
- 需要刷新网页才能用
- 快捷键 / 右键菜单也经常失效

## 根本原因
MV3 扩展的 `content_scripts` 声明注入**只在页面首次加载时生效**。

以下场景会导致已打开的标签页里没有 content script：
1. 扩展 reload / 更新
2. 浏览器重启后恢复的标签
3. 用户装好扩展之后才打开的页面

原代码的问题：
- 只做 `chrome.tabs.sendMessage`，失败后静默吞掉
- popup 的 `send()` 收到任何响应（包括失败）都 `window.close()`
- 没有 fallback 注入机制

结果就是“点了没反应、弹窗一闪就关、需要刷新”。

## 已做的修复

### 1. manifest.json
- 新增 `"scripting"` 权限，用于动态注入脚本。

### 2. background.js
- 增加 `ensureContentScript(tabId)`：
  - 先发 `WT_PING` 探测
  - 不通则用 `chrome.scripting.executeScript` 按顺序注入 5 个 content script
  - 注入后做几次短 ping（~300-400ms），确认 listener 已注册
- 所有入口（popup 指令、快捷键、右键菜单）都走这个注入兜底
- 修复了模块作用域里裸用 `WTLogger` 导致的潜在 ReferenceError
- popup 指令现在会把真实结果 `{ok, error?}` 返回给 popup

### 3. popup.js
- `send(action)` 改为 `async`，等待后台真实返回
- 只有 `{ok: true}` 才 `window.close()`
- 失败时把错误显示在弹窗的 status 区，不会静默关闭

### 4. content.js
- 顶部增加幂等守卫：
  ```js
  if (window.__wtInitialized) return;
  window.__wtInitialized = true;
  ```
  防止 manifest 声明注入 + 动态注入同时命中导致重复 listener。

### 5. 其它
- content script 响应 `WT_PING`
- 快捷键和右键菜单也改成先 ensure 再 sendMessage

## 如何安装 / 测试

1. 把整个 `网页翻译助手浏览器扩展插件源码` 文件夹复制到固定位置（不要每次都新建文件夹）。
2. 打开 Chrome 的 `chrome://extensions/`
3. 打开右上角“开发者模式”
4. 点击“加载已解压的扩展程序”，选中这个源码文件夹
5. 重要：**先不要刷新页面**，直接在新标签或已有标签上测试
6. 点扩展图标 → 填好 API Key / 模型 → 点“翻译页面”
7. 观察：
   - 第一次没 content script 时，扩展应该自动注入
   - popup 不会再无脑关闭，失败会显示错误
   - Alt+T 和右键菜单也应该能用

## 验证成功的标志
- 扩展 reload 后，已打开的页面点翻译不用刷新也能用
- popup 里失败时会显示具体错误，而不是直接关掉
- 日志里能看到“动态注入 content script”或“转发成功”

## 注意
- 某些 chrome:// 页面、扩展商店页面、受保护的页面无法注入，这是正常的。
- 如果仍然失败，请点 popup 里的“刷新”看日志，把最后几行贴出来。
