'use strict';

/**
 * 会生成产物的工具名单与产物路径提取（主进程 / 渲染层共用的唯一口径）。
 *
 * 主进程 agent-core.js（tool 事件里的 artifact）与渲染层 agent-panel.js（历史消息里的
 * 产物入口）都使用这里的同一份名单与提取规则；index.html 以 <script> 加载时挂在
 * window.MBArtifactTools，Node 侧用 require 引入。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else if (root) root.MBArtifactTools = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /** 会生成文件的工具：只有它们的成功结果才会被当作「可查看产物」。 */
  const ARTIFACT_TOOLS = new Set([
    'write_file', 'edit_file', 'save_text_clip',
    'capture_window', 'screenshot_tab', 'screenshot_element'
  ]);
  const ARTIFACT_PATH_KEYS = ['path', 'file', 'filePath', 'outputPath', 'savedPath'];

  /** 从工具结果里取产物路径；失败结果一律不算产物。 */
  function artifactPathOf(name, result) {
    if (!ARTIFACT_TOOLS.has(String(name || ''))) return '';
    if (!result || typeof result !== 'object' || result.ok === false) return '';
    for (const key of ARTIFACT_PATH_KEYS) {
      const v = result[key];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  }

  return { ARTIFACT_TOOLS, ARTIFACT_PATH_KEYS, artifactPathOf };
});
