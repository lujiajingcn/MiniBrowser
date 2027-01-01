# pdf-line-translate · MiniBrowser 通用的「PDF 逐行对照翻译」技能

把有文本层的单栏英文 PDF（技术书/教材/讲义）译成中文，并按原书版面重建一份**逐页逐行同位**的对照译本：页数、页面尺寸、每一行文字的位置/基线/字号、图、表线、代码块、超链接都保持原样，只替换文字。目录、索引、脚注上标、跨页段落都会处理。

这套东西来自把 xv6（RISC-V）教材（116 页）整本翻译成中文的实战流程，固化为可复用技能。

## 组成

| 文件 | 说明 |
|---|---|
| `SKILL.md` | 技能正文（≤12000 字符，纯文本指令）：触发条件、工具用法、译文规则、分批续做、校验与边界。安装到 `<userData>/AgentSkills/pdf-line-translate/SKILL.md` |
| `engine/engine.py` | 翻译引擎（纯 Python + PyMuPDF）：提取 → 单元化 → 跨页合并 → payload → 同位重建 → 校验；可命令行单用 |
| `engine/mcp_server.py` | MCP stdio server（newline JSON-RPC 2.0），给 MiniBrowser 智能体提供 5 个工具 |
| `configs/xv6.json` | xv6 书的精确分区/表格配置（自动探测不理想时用 `config` 覆盖；也作配置示例） |
| `install.py` | 安装器：复制技能到 userData、备份并更新 `agent-config.json`（enabledSkills + mcpServers） |
| `test/mcp_smoke_test.js` | 用 MiniBrowser 真实 `McpClient` 走完整 MCP 流程的冒烟测试 |

## 安装（Windows）

```bash
"C:/Program Files/Python312/python.exe" install.py
# 或先看会改什么：
"C:/Program Files/Python312/python.exe" install.py --dry-run
```

安装器做的事：
1. 复制 `SKILL.md`、`engine/`、`configs/`、`README.md` 到 `%APPDATA%\MiniBrowser\AgentSkills\pdf-line-translate\`；
2. 备份 `%APPDATA%\MiniBrowser\agent-config.json`（`.bak-<时间戳>`），然后：
   - `enabledSkills` 加入 `pdf-line-translate`；
   - `mcpServers` 写入 `id=pdf-translate`：`python engine/mcp_server.py`，env 带 `PYTHONIOENCODING=utf-8`、`MB_AGENT_WORKSPACE=<workspaceRoot>`。

重启 MiniBrowser 后生效：侧边栏智能体设置里应能看到技能已启用、MCP server `pdf-translate` 已连接（5 个工具 `pdf_probe / pdf_prepare / pdf_status / pdf_render / pdf_verify`）。
之后打开一本英文 PDF，对智能体说「按 PDF 逐行对照翻译技能，把这本书翻译成中文」即可。

依赖：Python 3.9+、`pymupdf`（`pip install pymupdf`）、Windows 自带中文字体（SimSun/SimHei/DengXian/Consolas，可在配置 `fonts` 里改路径）。

## MCP 工具

| 工具 | 作用 | 只读 |
|---|---|---|
| `pdf_probe` | 探查 PDF：页数、页面尺寸、文本层覆盖率，自动探测封面/目录/参考文献/索引/仅页码页分区 | ✓ |
| `pdf_prepare` | 解构版面为单元并分批（payloads/pNN.txt），返回批次表；可传 `config` 覆盖分区/表格规则；已有译文保留 | |
| `pdf_status` | 翻译进度：单元/批次/索引缺失、坏行、未知 id | ✓ |
| `pdf_render` | 按 `zh/zh_*.txt` 重建同位 PDF（默认工作目录 `translated.pdf`，可 `output`） | |
| `pdf_verify` | 页数/页面盒/缺译/坏行/可疑过短译文校验；`preview_pages` 渲染样张 PNG 到 `preview/` | ✓ |

工作区：`%APPDATA%\MiniBrowser\AgentWorkspace\pdf-line-translate\<workdir>\`（智能体 `write_file` 的相对根就是 AgentWorkspace，所以译文写在 `pdf-line-translate/<workdir>/zh/zh_NN.txt`）。

译文格式：每行 `uNNNN 译文`（一个空格），索引 `iNNN 译名`；脚注上标写 `^数字`；`¬` 是原文断词标记，译文写完整词。

## 命令行（不走 MCP 时）

```bash
python engine/engine.py probe  --source book.pdf [--config configs/xv6.json]
python engine/engine.py prepare --source book.pdf --workdir W [--config configs/xv6.json]
# 把 zh/zh_*.txt 放进 W 后：
python engine/engine.py render --workdir W [--out out.pdf]
python engine/engine.py verify --workdir W --preview 3,9,21
python engine/engine.py status --workdir W
```

## 工作流（引擎内部）

1. **extract**：`page.get_text("dict")` 逐行抽文本/bbox/基线/字号/字体/等宽字符数。
2. **build_units**：按配置分区（封面/目录/参考文献/索引/仅页码页）与版面启发式分类——代码块原样保留（等宽占比高、无字母、纯数字行）；表格（手工规则或页级自动识别：同基线多列、字号像正文、非小字图标签；单行表头需与同页主体表列对齐）；图内小字标签（DejaVu 或全小字）→ `label`（居中替换）；大字号 → 标题/章标签；`Figure/Table N.N:` → 图注；其余 → 段落并合并跨行/跨页段落（满行判定 + 左边界 + 行距阈值；跨页第二遍合并，句尾标点/页面底部截止）。
3. **payload**：按页边界切批（每批 ≤9000 源字符）生成 `payloads/pNN.txt` 与 `meta.json`。
4. **render**：对每个有译文的单元，`add_redact_annot(fill=False)` + `apply_redactions(images=NONE, graphics=NONE, text=REMOVE)` 只删原文本，再用 `TextWriter` 在原行 baseline 写中文；中文断行做贪心 + 避头尾 + 行尾标点 1em 溢出容差，行数超出则按 0.25pt 步长降字号（下限 base×0.55）；英文标识符用等宽字体（`mono_vocab.json`，从原书等宽文本自动生成）；脚注 `^N` 上标 0.62 倍；目录章行黑体/节行宋体+点线引导+页码右对齐；索引改「术语（中文）页码」；最后 `subset_fonts()` 压体积（26MB → 1.05MB）。
5. **verify**：页数、页面盒、缺译、坏行、可疑过短、可选样张 PNG。

## xv6 回归结论（本机实测）

- 用 `configs/xv6.json` 准备：1020 单元（可译 978、合并 dead 15、keep 27），目录 99 行，索引 265 条——与当初手工流程的 `units.json` **逐字段完全一致**（units/toc/index）。
- 渲染：116 页、1,050,600 字节，与已交付 `xv6-riscv-rev5-zh.pdf` **逐页 `get_text()` 完全一致**。
- 全自动（不传 config）：自动探测分区与手工完全一致（封面 [1]、目录 [3,4,5]、参考文献 [111,112]、索引 [113..116]、仅页码 [2,6,8,20,30,50,56,62,74,110]）；表格自动识别得到 992 单元（977 可译），因为自动模式把表格左列的代码样单元格（`int fork()`、`bcache.lock`）与文件名直接保留原文不建单元；可正常渲染 116 页。
- MCP 端到端（真实 `McpClient`）：probe → prepare(xv6 配置) → 978 单元译文填充 → status（978/978，27/27 批，索引 265/265）→ render（116 页，8.2s）→ verify（通过）；产物与交付 PDF 逐页文本一致。

## 已知限制

- 只支持**有文本层、单栏**的 PDF；扫描件需先 OCR；双栏按行堆叠会串行；公式密集的书会因文本抽取丢公式结构。
- 位图内文字保留英文；纯等宽代码块与参考文献页面正文保持原文（不译）。
- 自动探测/自动表格是启发式：分区不对时用 `config.pages` 覆盖（只需写要改的键），表格不对时用 `config.tables`（见 `configs/xv6.json` 格式）。
- MCP 写操作每次需用户确认（MiniBrowser 对非只读 MCP 工具的确认策略）；MCP 请求超时 30s，超长书 `pdf_probe`/`pdf_prepare`/`pdf_render` 可能接近该时限（xv6 实测 prepare≈3s、render≈8–12s）。
- 字体默认引用 Windows 系统字体；如需公开分发译文，建议把 `fonts` 换成开源字体（思源宋体/黑体等）。

## 卸载

删除 `%APPDATA%\MiniBrowser\AgentSkills\pdf-line-translate\`，并在智能体设置的 MCP 列表里移除 `pdf-translate`（或从 `agent-config.json` 的 `mcpServers`/`enabledSkills` 删掉对应项）。
