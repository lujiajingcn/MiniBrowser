# -*- coding: utf-8 -*-
"""
pdf-line-translate · MCP stdio server（供 MiniBrowser 侧边栏智能体调用）

传输：newline-delimited JSON-RPC 2.0（每行一条 JSON），与 MiniBrowser 的
agent-mcp.js / agent-mcp-client.js 约定一致。只写 stdout 协议消息；日志一律 stderr。

工具（mcp__pdf-translate__<name>）：
  pdf_probe   探查 PDF + 自动探测版面分区（只读）
  pdf_prepare 解构版面、生成分批 payload（写工作区）
  pdf_status  查看翻译进度（只读）
  pdf_render  按译文重建同位 PDF（写输出 PDF）
  pdf_verify  校验 + 可生成样张 PNG（只读 + 预览 PNG）

工作区：默认 %APPDATA%/MiniBrowser/AgentWorkspace（可用 MB_AGENT_WORKSPACE 覆盖），
工作目录：<workspace>/pdf-line-translate/<name>/（<name> 为 pdf_prepare 的 workdir）
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import engine  # noqa: E402

SERVER_NAME = "pdf-line-translate"
SERVER_VERSION = engine.ENGINE_VERSION
BASE_SUBDIR = "pdf-line-translate"
_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$")
_SLUG_SAFE = re.compile(r"[^A-Za-z0-9._-]+")


# ---------------------------------------------------------------------------
# 工作区 / 路径
# ---------------------------------------------------------------------------

def log(msg):
    try:
        sys.stderr.write("[pdf-line-translate] %s\n" % msg)
        sys.stderr.flush()
    except Exception:  # noqa: BLE001
        pass


def workspace_root():
    env = os.environ.get("MB_AGENT_WORKSPACE")
    if env:
        return os.path.abspath(env)
    appdata = os.environ.get("APPDATA")
    if appdata:
        return os.path.join(appdata, "MiniBrowser", "AgentWorkspace")
    return os.path.join(os.path.expanduser("~"), "MiniBrowserWorkspace")


def base_dir():
    return os.path.join(workspace_root(), BASE_SUBDIR)


def _slug_of(path):
    stem = os.path.splitext(os.path.basename(path))[0]
    slug = _SLUG_SAFE.sub("-", stem).strip("-._")[:60]
    return slug or "book"


def _resolve_workdir(arg):
    """接受 workdir 名（如 book-riscv-rev5）或其绝对路径/工作区相对路径。"""
    s = str(arg or "").strip()
    if not s:
        raise ValueError("缺少 workdir 参数")
    base = base_dir()
    if os.path.isabs(s):
        p = os.path.abspath(s)
        if os.path.dirname(p) != os.path.abspath(base):
            raise ValueError("workdir 必须位于 %s 之下" % base)
    elif "/" in s or "\\" in s:
        p = os.path.abspath(os.path.join(workspace_root(), s))
        if os.path.dirname(p) != os.path.abspath(base):
            raise ValueError("workdir 必须位于 %s 之下" % base)
    else:
        if not _NAME_RE.match(s):
            raise ValueError("workdir 名不合法：%s" % s)
        p = os.path.join(base, s)
    if not os.path.isdir(p):
        raise FileNotFoundError("工作目录不存在：%s（先调用 pdf_prepare）" % p)
    return p


def _rel_ws(path):
    try:
        return os.path.relpath(path, workspace_root()).replace("\\", "/")
    except ValueError:
        return path


def _check_pdf_output(output, workdir, source):
    """解析输出路径：缺省 workdir/translated.pdf；相对路径相对 workspace 根；绝对路径须 .pdf。"""
    if not output:
        return os.path.join(workdir, "translated.pdf")
    s = str(output).strip()
    if not s.lower().endswith(".pdf"):
        raise ValueError("输出文件必须是 .pdf：" + s)
    if not os.path.isabs(s):
        if ".." in re.split(r"[\\/]+", s):
            raise ValueError("输出路径不能包含 ..")
        p = os.path.abspath(os.path.join(workspace_root(), s))
    else:
        p = os.path.abspath(s)
    if source and os.path.normcase(p) == os.path.normcase(os.path.abspath(source)):
        raise ValueError("输出不能覆盖源 PDF：" + p)
    parent = os.path.dirname(p)
    if not os.path.isdir(parent):
        raise FileNotFoundError("输出目录不存在：" + parent)
    return p


# ---------------------------------------------------------------------------
# 文本输出辅助
# ---------------------------------------------------------------------------

def _fmt_list(xs, limit=12):
    xs = [str(x) for x in (xs or [])]
    if len(xs) <= limit:
        return "[" + ", ".join(xs) + "]"
    return "[" + ", ".join(xs[:limit]) + ", …共 %d 项]" % len(xs)


def _text_result(text, is_error=False):
    return {"content": [{"type": "text", "text": text}], "isError": bool(is_error)}


# ---------------------------------------------------------------------------
# 工具实现
# ---------------------------------------------------------------------------

def tool_probe(args):
    path = engine.source_path(args.get("path"))
    r = engine.probe(path)
    det = r["auto_pages"]
    lines = [
        "源文件：%s" % r["source"],
        "页数：%d｜页面尺寸：%s｜有文本层的页：%d/%d｜文字总量：%d 字符" % (
            r["pages"], r["page_rect"], r["text_pages"], r["pages"], r["total_chars"]),
        "自动探测分区（启发式，仅供参考；如不符可在 pdf_prepare 的 config.pages 里覆盖）：",
        "- 封面页：%s" % _fmt_list(det.get("cover")),
        "- 目录页：%s" % _fmt_list(det.get("toc")),
        "- 参考文献页：%s" % _fmt_list(det.get("bib")),
        "- 索引页：%s" % _fmt_list(det.get("index")),
        "- 仅页码/空白页：%s" % _fmt_list(det.get("skip")),
        "建议 workdir：%s" % r["suggested_workdir"],
    ]
    if r["text_pages"] < r["pages"] * 0.5:
        lines.append("⚠ 超过一半页面没有文本层（可能是扫描件/图片 PDF），逐行同位翻译不适用，请如实告知用户。")
    return "\n".join(lines)


def tool_prepare(args):
    path = engine.source_path(args.get("path"))
    config = args.get("config")
    if config is not None and not isinstance(config, dict):
        raise ValueError("config 必须是对象")
    if isinstance(config, dict) and isinstance(config.get("pages"), dict):
        # 只覆盖部分分区键时，其余用自动探测补齐
        auto = engine.autodetect_pages(path)
        for k in ("cover", "toc", "index", "bib", "skip"):
            if config["pages"].get(k) is None:
                config["pages"][k] = auto.get(k, [])
    name = str(args.get("workdir") or "").strip() or _slug_of(path)
    if not _NAME_RE.match(name):
        raise ValueError("workdir 名不合法（字母数字开头，最长 61 位，仅字母数字 . _ -）：" + name)
    workdir = os.path.join(base_dir(), name)

    # 已有工作目录且属于另一本书 → 拒绝（避免覆盖别的译文）
    cfg_path = os.path.join(workdir, "config.json")
    if os.path.isfile(cfg_path):
        try:
            old = json.load(open(cfg_path, "r", encoding="utf-8"))
            olds = old.get("source")
            if olds and os.path.normcase(os.path.abspath(olds)) != os.path.normcase(path):
                raise ValueError("workdir %s 已用于另一本书（%s），请换一个 workdir 名" % (name, olds))
        except ValueError:
            raise
        except Exception:  # noqa: BLE001
            pass

    os.makedirs(os.path.join(workdir, "zh"), exist_ok=True)
    meta = engine.prepare(path, workdir, overrides=config)
    c = meta["counts"]
    rel = _rel_ws(workdir)
    lines = [
        "已准备工作目录：%s" % name,
        "工作区相对路径：%s（智能体文件工具用它：%s/zh/zh_NN.txt）" % (rel, rel),
        "统计：单元 %d 个｜可译 %d｜合并并入 %d（dead）｜保留不译 %d（keep）｜目录 %d 行｜索引 %d 条" % (
            c["units"], c["translatable"], c["dead"], c["keep"], c["toc"], c["index"]),
        "分区：封面 %s｜目录 %s｜参考文献 %s｜索引 %s｜仅页码 %s" % (
            _fmt_list(meta["pagesPlan"]["cover"]), _fmt_list(meta["pagesPlan"]["toc"]),
            _fmt_list(meta["pagesPlan"]["bib"]), _fmt_list(meta["pagesPlan"]["index"]),
            _fmt_list(meta["pagesPlan"]["skip"])),
        "批次 %d 个（每批读 payloads/pNN.txt，把译文写到 zh/zh_NN.txt）：" % len(meta["batches"]),
    ]
    for i, b in enumerate(meta["batches"], 1):
        lines.append("- %s → zh/zh_%02d.txt：%s–%s，p%d–p%d，%d 字符" % (
            b["file"], i, b["first"], b["last"], b["pages"][0], b["pages"][1], b["chars"]))
    lines.append("- payloads/index.txt → zh/zh_index.txt：索引 %d 条（%s …）" % (
        meta["indexCount"],
        ("i001–i%03d" % meta["indexCount"]) if meta["indexCount"] else "无"))
    lines.append("译文格式：每行 `uNNNN 译文`（id 与译文之间一个空格，无冒号）；索引每行 `iNNN 译名`。可分批多次 write_file，文件名任意 zh_*.txt。")
    lines.append("下一步：read_file 读 payloads/p01.txt，翻译后 write_file 写 zh/zh_01.txt；完成用 pdf_status 核对，最后 pdf_render → pdf_verify。")
    return "\n".join(lines)


def tool_status(args):
    workdir = _resolve_workdir(args.get("workdir"))
    st = engine.status(workdir)
    name = os.path.basename(workdir)
    lines = [
        "工作目录：%s" % name,
        "单元：已译 %d / 可译 %d，缺 %d" % (st["translated"], st["total"], st["missing"]),
        "索引：已译 %d / %d" % (st["indexTranslated"], st["indexTotal"]),
    ]
    if st.get("counts"):
        c = st["counts"]
        lines.append("规模：单元 %d（可译 %d、dead %d、keep %d）｜目录 %d 行" % (
            c["units"], c["translatable"], c["dead"], c["keep"], c["toc"]))
    if st["missingSample"]:
        lines.append("缺失样例：%s" % _fmt_list(st["missingSample"], 20))
    if st["indexMissingSample"]:
        lines.append("索引缺失样例：%s" % _fmt_list(st["indexMissingSample"], 20))
    pending = [b for b in st["batches"] if b["state"] != "done"]
    done = len(st["batches"]) - len(pending)
    lines.append("批次：%d/%d 完成" % (done, len(st["batches"])))
    for b in st["batches"]:
        tag = {"done": "✓", "none": "未开始", "partial": "部分"}[b["state"]]
        extra = ""
        if b["state"] == "partial":
            extra = "（还缺 %d/%d，例：%s）" % (b["missing"], b["units"], _fmt_list(b["missingSample"], 6))
        elif b["state"] == "none":
            extra = "（%d 个单元）" % b["units"]
        lines.append("- [%s] %s → zh/%s：%s–%s%s" % (
            tag, b["file"], os.path.basename(b["file"]).replace("p", "zh_"), b["first"], b["last"], extra))
    if st["badLines"]:
        lines.append("⚠ 格式错误的译文行 %d 条（被忽略），样例：%s" % (
            len(st["badLines"]), "; ".join("%s:%s %r" % (x[0], x[1], x[2]) for x in st["badLines"][:5])))
    if st["unknownIds"]:
        lines.append("⚠ 未知 id（不在本书单元里）：%s" % _fmt_list(st["unknownIds"], 10))
    if st["missing"] == 0 and st["indexTotal"] == st["indexTranslated"]:
        lines.append("全部译完 → 下一步 pdf_render，然后 pdf_verify(preview_pages=[...])。")
    elif pending:
        nxt = pending[0]
        lines.append("下一批：%s（%s–%s）→ 写 zh/%s。" % (
            nxt["file"], nxt["first"], nxt["last"], os.path.basename(nxt["file"]).replace("p", "zh_")))
    return "\n".join(lines)


def tool_render(args):
    workdir = _resolve_workdir(args.get("workdir"))
    cfg = engine.read_workdir_config(workdir)
    out = _check_pdf_output(args.get("output"), workdir, cfg.get("source"))
    r = engine.render_pdf(workdir, out, cfg=cfg)
    lines = [
        "已输出：%s" % r["out"],
        "页数：%d｜大小：%d 字节｜耗时：%.1fs" % (r["pages"], r["size"], r["elapsed"]),
        "缺译单元：%d%s" % (len(r["missing"]), ("（如 " + _fmt_list(r["missing"], 10) + "）") if r["missing"] else ""),
    ]
    if r.get("badLines"):
        lines.append("⚠ 被忽略的译文坏行 %d 条（样例：%s）" % (
            len(r["badLines"]), "; ".join("%s:%s" % (x[0], x[1]) for x in r["badLines"][:5])))
    if r["missing"]:
        lines.append("提示：缺少译文的单元保留英文原文。可先补译后重新 pdf_render。")
    lines.append("下一步：pdf_verify(workdir=\"%s\", preview_pages=[…]) 做页数/缺译校验并生成样张。"
                 % os.path.basename(workdir))
    return "\n".join(lines)


def tool_verify(args):
    workdir = _resolve_workdir(args.get("workdir"))
    cfg = engine.read_workdir_config(workdir)
    out = _check_pdf_output(args.get("output"), workdir, cfg.get("source"))
    if not os.path.isfile(out):
        raise FileNotFoundError("找不到译本 %s（先 pdf_render）" % out)
    pv = args.get("preview_pages")
    if pv is not None:
        if not isinstance(pv, list):
            raise ValueError("preview_pages 必须是页码数组，如 [3, 9, 21]")
        pv = [int(x) for x in pv[:12]]
    rep = engine.verify(workdir, out, preview_pages=pv, cfg=cfg)
    lines = [
        "校验对象：%s" % rep["out"],
        "页数一致：%s（源 %d，译本 %d）" % ("✓" if rep["pages_ok"] else "✗", rep["pages_src"], rep["pages_out"]),
        "页面盒一致：%s%s" % ("✓" if rep["boxes_ok"] else "✗",
                            (" 差异页：" + _fmt_list([d[0] for d in rep["box_diff"]], 10)) if rep["box_diff"] else ""),
        "译文：%d / %d（缺 %d）" % (rep["translated"], rep["translatable"], len(rep["missing"])),
        "索引缺：%d" % len(rep["missing_index"]),
    ]
    if rep["missing"]:
        lines.append("缺失单元：%s" % _fmt_list(rep["missing"], 20))
    if rep["missing_index"]:
        lines.append("缺失索引：%s" % _fmt_list(rep["missing_index"], 20))
    if rep["bad_lines"]:
        lines.append("⚠ 格式错误译文行 %d 条：%s" % (
            len(rep["bad_lines"]), "; ".join("%s:%s" % (x[0], x[1]) for x in rep["bad_lines"][:5])))
    if rep["unknown_ids"]:
        lines.append("⚠ 未知 id：%s" % _fmt_list(rep["unknown_ids"], 10))
    if rep["suspicious_short"]:
        lines.append("提示：疑似过短译文 %d 条（可能漏译，可抽查）：%s" % (
            len(rep["suspicious_short"]),
            ", ".join("%s(%d→%d)" % (a, b, c) for a, b, c in rep["suspicious_short"][:10])))
    if rep["previews"]:
        lines.append("样张（可用 view_image 查看）：")
        for fp in rep["previews"]:
            lines.append("- %s" % fp)
    ok = (rep["pages_ok"] and rep["boxes_ok"] and not rep["missing"] and not rep["missing_index"])
    lines.append("结论：%s" % ("通过，可交付。" if ok else "未通过，先处理上面列出的缺失/差异。"))
    return "\n".join(lines)


TOOLS = [
    {
        "name": "pdf_probe",
        "description": "探查本地 PDF：页数、页面尺寸、文本层覆盖率，并自动探测目录/索引/参考文献/仅页码页分区（启发式，仅供参考）。只读，不写文件。翻译整本书前先调用。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "PDF 的绝对路径或 file:// URL"}
            },
            "required": ["path"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True},
    },
    {
        "name": "pdf_prepare",
        "description": "把 PDF 版面解构为翻译单元并分批：写工作目录（lines/units/payloads/zh），返回批次表。之后逐批读 payloads/pNN.txt、把译文写入 zh/zh_NN.txt（每行 `uNNNN 译文`）。已有 zh 译文保留。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "PDF 绝对路径或 file:// URL"},
                "workdir": {"type": "string", "description": "工作目录名（缺省按文件名生成）"},
                "config": {
                    "type": "object",
                    "description": "可选配置覆盖，如 {\"pages\":{\"toc\":[3,4,5]}}（只写要改的分区键，其余自动探测）",
                },
            },
            "required": ["path"],
            "additionalProperties": False,
        },
    },
    {
        "name": "pdf_status",
        "description": "查看翻译进度：可译单元已译/缺失、每个 payload 批次状态与缺失 id、索引词条进度、格式错误的译文行。只读。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "workdir": {"type": "string", "description": "pdf_prepare 返回的工作目录名"}
            },
            "required": ["workdir"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True},
    },
    {
        "name": "pdf_render",
        "description": "按工作区译文重建 PDF（逐页逐行同位替换，保留原版面/图表/页数）。默认输出工作目录 translated.pdf，可用 output 指定（绝对路径或相对工作区路径，.pdf）。返回缺译数/页数/大小。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "workdir": {"type": "string", "description": "工作目录名"},
                "output": {"type": "string", "description": "可选输出路径（.pdf）"},
            },
            "required": ["workdir"],
            "additionalProperties": False,
        },
    },
    {
        "name": "pdf_verify",
        "description": "校验译本与原书：页数/页面盒一致、缺译单元与索引、坏行、疑似过短译文；preview_pages 可传页码数组（如 [3,9,21]）把样张渲染为 PNG 存工作区 preview/ 供 view_image 查看。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "workdir": {"type": "string", "description": "工作目录名"},
                "output": {"type": "string", "description": "可选：要校验的译本路径（默认工作目录 translated.pdf）"},
                "preview_pages": {
                    "type": "array",
                    "items": {"type": "integer"},
                    "description": "要生成样张的页码（1 起，最多 12 页）",
                },
            },
            "required": ["workdir"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True},
    },
]

_DISPATCH = {
    "pdf_probe": tool_probe,
    "pdf_prepare": tool_prepare,
    "pdf_status": tool_status,
    "pdf_render": tool_render,
    "pdf_verify": tool_verify,
}


# ---------------------------------------------------------------------------
# JSON-RPC 分发
# ---------------------------------------------------------------------------

def handle_message(msg):
    if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
        return None
    method = msg.get("method")
    mid = msg.get("id")
    has_id = "id" in msg

    if method == "initialize":
        return {"jsonrpc": "2.0", "id": mid, "result": {
            "protocolVersion": "2024-11-05",
            "capabilities": {"tools": {}},
            "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
        }}
    if method == "notifications/initialized":
        return None
    if method == "ping":
        if has_id:
            return {"jsonrpc": "2.0", "id": mid, "result": {}}
        return None
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": mid, "result": {"tools": TOOLS}}
    if method == "tools/call":
        params = msg.get("params") or {}
        name = params.get("name")
        args = params.get("arguments") or {}
        fn = _DISPATCH.get(name)
        if fn is None:
            return {"jsonrpc": "2.0", "id": mid, "result": _text_result("未知工具：%s" % name, True)}
        if not isinstance(args, dict):
            return {"jsonrpc": "2.0", "id": mid, "result": _text_result("arguments 必须是对象", True)}
        try:
            text = fn(args)
            return {"jsonrpc": "2.0", "id": mid, "result": _text_result(text)}
        except Exception as e:  # noqa: BLE001
            log("tool %s failed: %s\n%s" % (name, e, traceback.format_exc()))
            return {"jsonrpc": "2.0", "id": mid,
                    "result": _text_result("%s：%s" % (type(e).__name__, e), True)}
    if has_id:
        return {"jsonrpc": "2.0", "id": mid,
                "error": {"code": -32601, "message": "Method not found: %s" % method}}
    return None


def _send(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def serve():
    try:
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
        sys.stdout.reconfigure(encoding="utf-8", newline="\n")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:  # noqa: BLE001
        pass
    log("server ready (workspace=%s)" % workspace_root())
    buf = ""
    while True:
        chunk = sys.stdin.readline()
        if chunk == "":
            break
        line = chunk.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:  # noqa: BLE001
            log("bad json line: %r" % line[:120])
            continue
        try:
            resp = handle_message(msg)
        except Exception as e:  # noqa: BLE001
            log("dispatch error: %s\n%s" % (e, traceback.format_exc()))
            if isinstance(msg, dict) and "id" in msg:
                resp = {"jsonrpc": "2.0", "id": msg.get("id"),
                        "error": {"code": -32603, "message": str(e)}}
            else:
                resp = None
        if resp is not None:
            _send(resp)
    log("stdin closed, exit")


if __name__ == "__main__":
    serve()
