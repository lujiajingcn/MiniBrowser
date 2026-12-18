# iconv-lite vendor 副本的本地补丁说明

本目录是 `iconv-lite@0.6.3` 的 vendor 副本（来源：`node_modules/iconv-lite`，
复制了 `lib/`、`encodings/`、`package.json`、`LICENSE`），供打包版使用——
`package.json` 的 `build.files` 以 `!node_modules/**/*` 排除 npm 依赖，
裸 `require('iconv-lite')` 在打包版无法解析（详见 doc-convert.js / console-encoding.js 的加载策略）。

## 补丁 1：safer-buffer 改为随包副本 + 相对 require（8 个文件）

**原因**：iconv-lite 依赖 `safer-buffer`（裸 specifier）。若按 npm 惯例放进
`vendor/iconv-lite/node_modules/safer-buffer/`，会被 electron-builder 的
`AppFileWalker` 硬编码剪枝（任何以 `/node_modules` 结尾的目录默认不入包，
除非开 `includeSubNodeModules`——那会让每次构建遍历 586MB 的顶层 node_modules）。

**做法**：safer-buffer 原样复制到 `vendor/iconv-lite/safer-buffer/`（不叫 node_modules，
不被剪枝；`vendor/iconv-lite/**/*` 白名单覆盖），并把以下 8 个文件里的
`require("safer-buffer")` / `require('safer-buffer')` 改为 `require("../safer-buffer")`
（这些文件都在 iconv-lite 根的一级子目录下，相对路径一致）：

- `lib/index.js`（第 3 行）
- `lib/streams.js`（第 3 行）
- `encodings/dbcs-codec.js`（第 2 行）
- `encodings/internal.js`（第 2 行）
- `encodings/sbcs-codec.js`（第 2 行）
- `encodings/utf16.js`（第 2 行）
- `encodings/utf7.js`（第 2 行）
- `encodings/utf32.js`（第 3 行）

除 require 路径外**未改动任何 iconv-lite 代码**；safer-buffer 目录本身原样未动。

## 升级 iconv-lite 时

1. 重新复制 `lib/`、`encodings/`、`package.json`、`LICENSE` 到本目录；
2. 重新执行上述 8 处（或更多，视新版本引用点而定）`require("safer-buffer")` → `require("../safer-buffer")` 替换，
   可用 `grep -rn "safer-buffer" lib encodings` 核对；
3. `node -e "const i=require('./vendor/iconv-lite'); console.log(i.decode(i.encode('中文','gbk'),'gbk'))"` 应输出「中文」；
4. 跑 `npm run test:doc`。