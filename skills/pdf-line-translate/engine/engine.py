# -*- coding: utf-8 -*-
"""
pdf-line-translate engine
=========================

把一本有文本层的 PDF 逐行翻译成目标语言（默认中→），**逐页逐行同位重建**：
原 PDF 的版式（页数、页面盒、每一行文本的位置/基线/字号、矢量图、图片、表格线、
超链接）全部保留，只把文字替换为译文。依赖 PyMuPDF（pymupdf >= 1.24）。

流程（prepare → 翻译 → render → verify）：
    prepare : PDF -> lines.json -> units.json -> payloads/pNN.txt + meta.json
    翻译    : 由调用方按 payload 写出 zh/zh_*.txt（每行 `uNNNN 译文` / `iNNN 译文`）
    render  : units.json + zh -> 输出 PDF（原文本 redact，用 TextWriter 原位写译文）
    verify  : 页数/页面盒/缺译检查 + 样张 PNG

不依赖 Electron；主进程外的 MCP server 直接 import 本模块。
也可命令行直接用：
    python engine.py probe  --source book.pdf
    python engine.py prepare --source book.pdf --workdir W [--config cfg.json]
    python engine.py render --workdir W --out out.pdf
    python engine.py verify --source book.pdf --workdir W
"""
from __future__ import annotations

import argparse
import collections
import copy
import glob
import json
import os
import re
import sys
import time
import urllib.parse
from pathlib import Path

import pymupdf

ENGINE_VERSION = "1.0.0"

# ---------------------------------------------------------------------------
# 默认配置（通用英文学术书/技术书的版面启发式；xv6 特化项在 configs/xv6.json）
# ---------------------------------------------------------------------------

DEFAULT_CONFIG = {
    "engineVersion": ENGINE_VERSION,
    # None → 自动探测分区；也可以显式给 {"cover":[],"toc":[],"index":[],"bib":[],"skip":[]}
    "pages": None,
    # 表格页列宽规则：每项 {"page":11,"blocks":[0,1],"cols":[[x_limit,right,"rel"|"abs"],...],"skipX0":{"1":200}}
    "tables": [],
    # 表格里原样保留的文件名单元（不翻译）
    "keepFileRe": r"^[\w]+\.[chS]$",
    "fontsSubstr": {"mono": "Mon", "small": ["DejaVu"]},
    # 表格自动识别（无手工 tables 规则时的启发式）：同一基线多列、字号像正文
    "autoTable": {
        "enabled": True,
        "minSz": 10.0,
        "maxSz": 16.0,
        "xTol": 6.0,
        "pad": 4.0,
        "minCols": 2,
        "maxCols": 4,
        "minMultiRowsFraction": 0.3,
    },
    "layout": {
        "pageRight": None,         # None → 页面宽 - 72pt

        "fullLineX1": 528.0,       # 行 x1 达到此值才算“满行”，可跨行/跨页续接
        "leftMarginMax": 81.0,     # 段落首行 x0 上限（左边界）
        "lineGapMax": 34.0,        # 同页续行基线间距上限
        "maxParagraphSlots": 80,
        "headingMinSz": 17.0,
        "smallSzMax": 9.5,
        "verbatimNumberSzMax": 10.9,
        "verbatimMonoSlack": 2,
        "labelWidthFactor": 1.55,
        "labelWidthPad": 6,
        "labelMinWidth": 36,
        "captionMaxW": 470.0,
        "captionCenterX0": 90.0,
        "coverTitleSz": 20.0,
        "coverDateSz": 14.0,
        "coverMaxW": 470.0,
        "footerBaseMin": 705.0,
        "footerX0Min": 290.0,
        "footerSize": 12.0,
        "tocSkipRightX0": None,    # None → pageRight - 25
        "tocPageRight": None,      # None → pageRight
        "indexPageNumberX0": 280.0,
        "indexPageNumberBase": 700.0,
        "indexColSplit": 290.0,
        "indexSubX0": 310.0,
        "merge2MinBase": 600.0,
        "merge2AbortHeadingSz": 11.0,
    },
    "patterns": {
        "chapterLabel": r"^Chapter\s+\d+$",
        "caption": r"^(Figure|Table)\s*\d+\.\d+:",
        "numberOnly": r"\d+(\.\d+)?",
        "tocRow": r"^(\d+(?:\.\d+)?)\s*",
        "indexRow": r"^(.*?)((?:,\s*\d+(?:[\u2013-]\d+)?)+)\s*$",
    },
    "fonts": {
        "song": "C:/Windows/Fonts/simsun.ttc",
        "hei": "C:/Windows/Fonts/simhei.ttf",
        "deng": "C:/Windows/Fonts/Deng.ttf",
        "mono": "C:/Windows/Fonts/consola.ttf",
    },
    "render": {
        "monoScale": 0.93,
        "supScale": 0.62,
        "supShiftEm": 0.38,
        "closeOverflowEm": 1.0,
        "lineMinAbs": 5.0,
        "lineMinRatio": 0.55,
        "widthStep": 0.25,
        "fitMin": 5.0,
        "redactPad": 0.45,
        "toc": {
            "enabled": True,
            "fontSize": 12.0,
            "chapterNumX": 72.0,
            "chapterTitleX": 89.9,
            "sectionNumX": 89.9,
            "sectionTitleX": 117.4,
            "sectionLimit": None,      # None → pageRight - 22.7
            "pageRight": None,         # None → layout.pageRight
            "fitMin": 8.0,
            "titleGap": 4.0,
            "leaderGap": 5.0,
        },
        "index": {
            "enabled": True,
            "fontSize": 12.0,
            "leftLimit": 288.0,
            "rightLimit": 530.0,
            "fitMin": 7.5,
        },
        "payloadChars": 9000,
    },
}

_CJK_OPEN = "（《「『【〈“‘"
_CJK_CLOSE = "，。、；：？！）》」』】〉”’…·"
_LATIN_CHARS = set(
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_"
    "()[]{}<>*&|+\\/.,;:?!'\"=@#$%^~-"
)
_SEG_RE = re.compile(
    r"[A-Za-z0-9_][A-Za-z0-9_()\[\]{}<>*&|+\\/.,;:?!'\"=@#$%^~\-]*|[^A-Za-z0-9_]+"
)
_SUP_RE = re.compile(r"\^(\d+)")
_ZH_LINE_RE = re.compile(r"^([ui]\d+)\s+(.*\S)\s*$")


# ---------------------------------------------------------------------------
# 配置
# ---------------------------------------------------------------------------

def deep_merge(base, over):
    out = copy.deepcopy(base)
    for k, v in (over or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = deep_merge(out[k], v)
        else:
            out[k] = copy.deepcopy(v)
    return out


def load_config(overrides=None, config_path=None):
    cfg = copy.deepcopy(DEFAULT_CONFIG)
    if config_path:
        with open(config_path, "r", encoding="utf-8") as f:
            cfg = deep_merge(cfg, json.load(f))
    if overrides:
        cfg = deep_merge(cfg, overrides)
    return cfg


def resolve_layout(cfg, source=None):
    """补齐依赖页面宽度的派生量（pageRight / 目录点线终点 / 页脚右侧等）。"""
    lay = cfg["layout"]
    w = 612.0
    if source and os.path.isfile(source):
        doc = pymupdf.open(source)
        w = float(doc[0].rect.width)
        doc.close()
    if not lay.get("pageRight"):
        lay["pageRight"] = round(w - 72.0, 1)
    if lay.get("tableRightEdge") is None:
        lay["tableRightEdge"] = round(w - 20.0, 1)
    pr = float(lay["pageRight"])
    if lay.get("tocPageRight") is None:
        lay["tocPageRight"] = pr
    if lay.get("tocSkipRightX0") is None:
        lay["tocSkipRightX0"] = round(pr - 25.0, 1)
    toc = cfg["render"]["toc"]
    if not toc.get("pageRight"):
        toc["pageRight"] = pr
    if toc.get("sectionLimit") is None:
        toc["sectionLimit"] = round(pr - 22.7, 1)
    return cfg


def _norm_pages(pages):
    out = {}
    for k in ("cover", "toc", "index", "bib", "skip"):
        v = (pages or {}).get(k) or []
        out[k] = sorted(set(int(x) for x in v))
    return out


def source_path(path):
    """接受绝对路径 / file:// URL，返回规范绝对路径。"""
    s = str(path or "").strip()
    if s.lower().startswith("file://"):
        p = urllib.parse.urlparse(s)
        s = urllib.parse.unquote(p.path)
        if re.match(r"^/[A-Za-z]:", s):
            s = s[1:]
    s = os.path.abspath(s)
    if not os.path.isfile(s):
        raise FileNotFoundError("找不到源 PDF：" + s)
    return s


# ---------------------------------------------------------------------------
# 自动分区探测（best effort，结果可在 prepare 时用 config.pages 覆盖）
# ---------------------------------------------------------------------------

def _page_rows(pg):
    """一页的文字行：[(text, size, x0, x1, base)]，按 block/line 顺序。"""
    rows = []
    d = pg.get_text("dict")
    for b in d.get("blocks", []):
        if b.get("type") != 0:
            continue
        for l in b.get("lines", []):
            spans = [s for s in l.get("spans", []) if s.get("text")]
            if not spans:
                continue
            txt = "".join(s["text"] for s in spans).strip()
            if not txt:
                continue
            rows.append((
                txt,
                round(max(s["size"] for s in spans), 1),
                min(s["bbox"][0] for s in spans),
                max(s["bbox"][2] for s in spans),
                max(s["origin"][1] for s in spans),
            ))
    return rows


def autodetect_pages(source, cfg=None):
    """按页面文本形态探测 cover/toc/index/bib/skip，返回 {cover,toc,index,bib,skip}。"""
    cfg = cfg or DEFAULT_CONFIG
    lay = cfg["layout"]
    doc = pymupdf.open(source)
    n = doc.page_count
    rows_by_page = {i + 1: _page_rows(doc[i]) for i in range(n)}
    doc.close()

    def big_texts(rows):
        return [r[0].strip() for r in rows if r[1] >= 20.0]

    toc_head, index_head, bib_head = None, None, None
    for pg in range(1, n + 1):
        for t in big_texts(rows_by_page[pg]):
            tl = t.lower()
            if toc_head is None and t in ("Contents", "Table of Contents", "CONTENTS") or tl == "table of contents":
                toc_head = pg
            if index_head is None and t.strip() in ("Index", "INDEX", "索引"):
                index_head = pg
            if bib_head is None and t.strip() in ("Bibliography", "References", "REFERENCES", "参考文献"):
                bib_head = pg

    def is_toc_like(pg):
        rows = rows_by_page.get(pg) or []
        if not rows or len(rows) < 8:
            return False
        endnum = sum(1 for r in rows if re.search(r"\d\s*$", r[0]) and r[3] >= 300)
        return endnum >= max(5, len(rows) * 0.3)

    def is_index_like(pg):
        rows = rows_by_page.get(pg) or []
        if not rows or len(rows) < 8:
            return False
        endnum = sum(1 for r in rows if re.search(r"\d\s*$", r[0]))
        return endnum >= len(rows) * 0.5

    toc, index, bib = [], [], []
    if toc_head:
        toc.append(toc_head)
        p = toc_head + 1
        while p <= n and is_toc_like(p) and p != index_head:
            toc.append(p)
            p += 1
    if index_head:
        index.append(index_head)
        p = index_head + 1
        while p <= n and is_index_like(p):
            index.append(p)
            p += 1
    if bib_head and bib_head not in toc and bib_head not in index:
        bib.append(bib_head)
        p = bib_head + 1
        while p <= n and p not in toc and p not in index and not big_texts(rows_by_page[p]):
            bib.append(p)
            p += 1

    # cover：第 1 页有大标题
    cover = []
    if rows_by_page.get(1) and any(r[1] >= lay["coverTitleSz"] for r in rows_by_page[1]):
        cover = [1]

    taken = set(cover) | set(toc) | set(index) | set(bib)
    skip = []
    for pg in range(1, n + 1):
        if pg in taken:
            continue
        rows = rows_by_page[pg]
        if not rows:
            skip.append(pg)
            continue
        # 只有页脚页码的页
        foot = all(
            re.fullmatch(r"\d+", r[0].strip())
            and r[4] > lay["footerBaseMin"] - 5
            and r[1] <= lay["footerSize"] + 0.5
            for r in rows
        )
        if foot:
            skip.append(pg)
    return {"cover": cover, "toc": toc, "index": index, "bib": bib, "skip": skip,
            "auto": True}


# ---------------------------------------------------------------------------
# 1. 提取
# ---------------------------------------------------------------------------

def extract_lines(source, cfg):
    """抽行级文本与版面信息 -> list[dict]，字段与原 extract.py 一致。"""
    mono_key = cfg["fontsSubstr"]["mono"]
    doc = pymupdf.open(source)
    recs = []
    for pi, pg in enumerate(doc):
        d = pg.get_text("dict")
        for bi, b in enumerate(d["blocks"]):
            if b["type"] != 0:
                continue
            for li, l in enumerate(b["lines"]):
                spans = [s for s in l["spans"] if s["text"]]
                if not spans:
                    continue
                txt = "".join(s["text"] for s in spans)
                if not txt.strip():
                    continue
                x0 = min(s["bbox"][0] for s in spans)
                x1 = max(s["bbox"][2] for s in spans)
                y0 = min(s["bbox"][1] for s in spans)
                y1 = max(s["bbox"][3] for s in spans)
                cand = sorted(spans, key=lambda s: (-s["size"], 1 if mono_key in s["font"] else 0))
                base = cand[0]["origin"][1]
                fonts = collections.Counter()
                for s in spans:
                    fonts[s["font"]] += len(s["text"])
                sz = round(max(s["size"] for s in spans), 1)
                nchar = len(txt.strip())
                mono = sum(v for k, v in fonts.items() if mono_key in k)
                recs.append(dict(
                    page=pi + 1, block=bi, line=li,
                    x0=round(x0, 1), x1=round(x1, 1), y0=round(y0, 1), y1=round(y1, 1),
                    base=round(base, 1), sz=sz, nchar=nchar, mono=mono,
                    fonts={k: v for k, v in fonts.items()},
                    text=txt,
                ))
    npages = doc.page_count
    doc.close()
    return recs, npages


def build_mono_vocab(lines):
    """从源文等宽文本（正文行内代码 + 代码块）自动生成“等宽标识符”词表。

    译文里出现的、命中词表的小写英文 token 会用等宽字体绘制（与原书等宽标识符
    风格一致）；未命中但带下划线/括号等特征的 token 也会被判为等宽（见 renderer）。
    """
    vocab = set()
    for r in lines:
        if (r.get("mono") or 0) <= 0:
            continue
        for tok in re.findall(r"[A-Za-z_][A-Za-z0-9_]*", r["text"]):
            if len(tok) >= 2 and tok.islower():
                vocab.add(tok)
    return sorted(vocab)


# ---------------------------------------------------------------------------
# 2. 单元化（对应原 build_units.py；所有常量来自 cfg["layout"]）
# ---------------------------------------------------------------------------

def _is_verbatim(r, lay):
    t = r["text"].strip()
    if r["mono"] > 0 and r["mono"] >= r["nchar"] - t.count(" ") - lay["verbatimMonoSlack"]:
        return True
    if not re.search(r"[A-Za-z]", t):
        return True
    if r["sz"] <= lay["verbatimNumberSzMax"] and re.fullmatch(r"[\d\s.,:;()\[\]\-]+", t):
        return True
    return False


def _slot_of(r, maxw=None, align="left", **kw):
    d = dict(page=r["page"], x0=r["x0"], x1=r["x1"], y0=r["y0"], y1=r["y1"], base=r["base"],
             sz=r["sz"], text=r["text"], bi=r["_i"], align=align)
    if maxw is not None:
        d["maxw"] = maxw
    d.update(kw)
    return d


def _join_lines(texts):
    out = ""
    for i, t in enumerate(texts):
        t = t.strip()
        if i == 0:
            out = t
            continue
        if out.endswith("-"):
            out = out[:-1] + "\u00ac" + t
        elif out.endswith(("\u2013", "\u2014", "/")):
            out = out + t
        else:
            out = out + " " + t
    return out


_CJK_RE = re.compile(r"[\u4e00-\u9fff]")


def _looks_code(text):
    """表格单元格是否“代码样”（保留原文不译）：C 声明/调用、含 -> 、单 token 含 . 或 _。"""
    t = (text or "").strip()
    if not t or _CJK_RE.search(t) or len(t) > 60:
        return False
    if "->" in t:
        return True
    if len(t) <= 40 and "(" in t and ")" in t and re.search(r"[A-Za-z_][A-Za-z0-9_]*\s*\(", t):
        return True
    if " " not in t and ("." in t or "_" in t):
        return True
    return False


def _auto_table_candidate(ls, cfg, lay, pat):
    """单个块能否作为自动表格候选：同行多列、字号像正文、非小字图标签/标题/图注。"""
    at = cfg.get("autoTable") or {}
    if not at.get("enabled", True) or len(ls) < 2:
        return None
    szs = [r["sz"] for r in ls]
    if not (float(at.get("minSz", 10.0)) <= max(szs) <= float(at.get("maxSz", 16.0))):
        return None
    if any(r["sz"] >= lay["headingMinSz"] for r in ls):
        return None
    if re.match(pat["caption"], ls[0]["text"].strip()):
        return None
    blk_fonts = set(f for r in ls for f in r["fonts"])
    small_subs = cfg["fontsSubstr"]["small"]
    if (any(any(sub in f for sub in small_subs) for f in blk_fonts)
            or all(r["sz"] <= lay["smallSzMax"] for r in ls)):
        return None
    ycnt = collections.Counter(round(r["base"]) for r in ls)
    multi = sum(1 for c in ycnt.values() if c >= 2)
    if multi < 1 or multi < len(ycnt) * float(at.get("minMultiRowsFraction", 0.3)):
        return None
    tol = float(at.get("xTol", 6.0))
    cols = []
    for x in sorted(r["x0"] for r in ls):
        if not cols or x - cols[-1] > tol:
            cols.append(x)
    if not (int(at.get("minCols", 2)) <= len(cols) <= int(at.get("maxCols", 4))):
        return None
    return {"cols": cols, "rows": len(ycnt), "multi": multi}


def _auto_table_map(cfg, block_list, lay, pat):
    """页级自动表格：多行多列块=主体表；单行多列块若与同页主体表列对齐则视为表头。

    这样能避免把图内并排小标签（如 "Process 1 | Scheduler | Process 2"）误判为表格。
    """
    tol = float((cfg.get("autoTable") or {}).get("xTol", 6.0))
    cands = {}
    primaries = []
    for bk, ls in block_list:
        ls = sorted(ls, key=lambda r: (round(r["base"]), r["x0"]))
        c = _auto_table_candidate(ls, cfg, lay, pat)
        if not c:
            continue
        cands[bk] = c
        if c["rows"] >= 2 and c["multi"] >= 2:
            primaries.append(c["cols"])
    out = {}
    for bk, c in cands.items():
        if c["rows"] >= 2 and c["multi"] >= 2:
            out[bk] = c["cols"]
        elif primaries and any(any(abs(c1 - c2) <= tol for c1 in c["cols"] for c2 in pc) for pc in primaries):
            out[bk] = c["cols"]
    return out


def _table_rule(cfg, pg, bk):
    for rule in cfg.get("tables") or []:
        if int(rule.get("page", -1)) == pg and bk in [int(x) for x in (rule.get("blocks") or [])]:
            return rule
    return None


def _table_maxw(rule, bk, x0):
    skip = (rule.get("skipX0") or {}).get(str(bk))
    if skip is not None and x0 < float(skip):
        return None
    for c in rule.get("cols") or []:
        limit, val = float(c[0]), float(c[1])
        mode = c[2] if len(c) > 2 else "rel"
        if x0 < limit:
            return (val - x0) if mode == "rel" else val
    return None


def build_units(lines, npages, cfg):
    """lines -> (units, toc_rows, index_rows)。行为与原 build_units.py 一致。"""
    lay = cfg["layout"]
    pat = cfg["patterns"]
    pages = _norm_pages(cfg["pages"])
    TOC_PAGES = set(pages["toc"])
    IDX_PAGES = set(pages["index"])
    BIB_PAGES = set(pages["bib"])
    SKIP_PAGES = set(pages["skip"])
    COVER_PAGES = set(pages["cover"])

    recs = [dict(r) for r in lines]
    for i, r in enumerate(recs):
        r["_i"] = i
    by_page = collections.defaultdict(list)
    for r in recs:
        by_page[r["page"]].append(r)

    units = []

    def add_unit(kind, slots, raw, **extra):
        if isinstance(raw, str):
            raw = [raw]
        d = dict(kind=kind, slots=slots, raw=raw, src=_join_lines(raw), **extra)
        units.append(d)
        return d

    used = set()
    heading_num_map = {}

    # ---------------- 封面页 ----------------
    for pg in sorted(COVER_PAGES):
        for r in by_page.get(pg, []):
            used.add(r["_i"])
            t = r["text"].strip()
            if r["sz"] >= lay["coverTitleSz"]:
                cx = (r["x0"] + r["x1"]) / 2
                add_unit("title", [_slot_of(r, maxw=lay["coverMaxW"], align="center", cx=cx)], t)
            elif r["sz"] >= lay["coverDateSz"] and re.search(r"\d", t):
                cx = (r["x0"] + r["x1"]) / 2
                add_unit("date", [_slot_of(r, maxw=lay["coverMaxW"], align="center", cx=cx)], t)

    # ---------------- 参考文献页（只译大标题，其余保留原文） ----------------
    for pg in sorted(BIB_PAGES):
        for r in by_page.get(pg, []):
            used.add(r["_i"])
            if r["sz"] >= 20:
                add_unit("heading", [_slot_of(r, maxw=lay["pageRight"] - r["x0"])], r["text"].strip())

    # ---------------- 一般页 ----------------
    body_pages = [p for p in range(1, npages + 1)
                  if p not in TOC_PAGES and p not in BIB_PAGES and p not in IDX_PAGES
                  and p not in SKIP_PAGES and p not in COVER_PAGES]
    for pg in body_pages:
        lines_pg = [r for r in by_page.get(pg, []) if r["_i"] not in used]
        rest = []
        for r in lines_pg:
            if (r["sz"] == lay["footerSize"] and r["x0"] >= lay["footerX0Min"]
                    and r["base"] > lay["footerBaseMin"] and re.fullmatch(r"\d+", r["text"].strip())):
                used.add(r["_i"])
            else:
                rest.append(r)
        blocks = collections.OrderedDict()
        for r in rest:
            blocks.setdefault(r["block"], []).append(r)
        block_list = sorted(blocks.items(), key=lambda kv: min(x["base"] for x in kv[1]))
        auto_cols = _auto_table_map(cfg, block_list, lay, pat)
        for bk, ls in block_list:
            ls = sorted([r for r in ls if r["_i"] not in used], key=lambda r: (round(r["base"]), r["x0"]))
            if not ls:
                continue
            for r in ls:
                used.add(r["_i"])
            # 代码块
            if all(_is_verbatim(r, lay) for r in ls):
                continue
            # 手工表格规则（config.tables，最高优先）
            rule = _table_rule(cfg, pg, bk)
            if rule is not None:
                for r in ls:
                    if _is_verbatim(r, lay):
                        continue
                    mw = _table_maxw(rule, bk, r["x0"])
                    if mw is None:
                        continue
                    add_unit("cell", [_slot_of(r, maxw=mw)], r["text"].strip())
                continue
            # 自动表格（页级判定结果）：同基线多列、字号像正文的表格/表头
            if bk in auto_cols:
                cols = auto_cols[bk]
                at = cfg.get("autoTable") or {}
                tol = float(at.get("xTol", 6.0))
                right_edge = lay.get("tableRightEdge") or lay["pageRight"]
                for r in ls:
                    if _is_verbatim(r, lay) or _looks_code(r["text"]):
                        continue
                    nxt = [c for c in cols if c > r["x0"] + tol / 2.0]
                    right = nxt[0] if nxt else right_edge
                    mw = right - r["x0"] - float(at.get("pad", 4.0))
                    add_unit("cell", [_slot_of(r, maxw=mw)], r["text"].strip())
                continue
            # 图/小字标签
            fonts = set(f for r in ls for f in r["fonts"])
            small_subs = cfg["fontsSubstr"]["small"]
            is_small = any(any(sub in f for sub in small_subs) for f in fonts) or all(r["sz"] <= lay["smallSzMax"] for r in ls)
            ycnt = collections.Counter(round(r["base"]) for r in ls)
            is_multicol = any(c >= 2 for c in ycnt.values())
            is_caption_head = bool(re.match(pat["caption"], ls[0]["text"].strip()))
            if is_small or (is_multicol and not any(r["sz"] >= lay["headingMinSz"] for r in ls) and not is_caption_head):
                for r in ls:
                    if _is_verbatim(r, lay):
                        continue
                    t = r["text"].strip()
                    cx = (r["x0"] + r["x1"]) / 2
                    mw = max(lay["labelMinWidth"], round((r["x1"] - r["x0"]) * lay["labelWidthFactor"] + lay["labelWidthPad"]))
                    add_unit("label", [_slot_of(r, maxw=mw, align="center", cx=cx)], t)
                continue
            # 标题
            if any(r["sz"] >= lay["headingMinSz"] for r in ls):
                pending_num = None
                for r in ls:
                    if r["sz"] < lay["headingMinSz"]:
                        add_unit("para", [_slot_of(r, maxw=lay["pageRight"] - r["x0"])], r["text"].strip(),
                                 raw=[r["text"]], forced=True)
                        continue
                    t = r["text"].strip()
                    if re.fullmatch(pat["numberOnly"], t):
                        pending_num = t
                        continue
                    if re.match(pat["chapterLabel"], t):
                        pending_num = re.search(r"\d+", t).group(0)
                        kind = "chapterlabel"
                    else:
                        kind = "heading"
                    u = add_unit(kind, [_slot_of(r, maxw=lay["pageRight"] - r["x0"])], t)
                    if pending_num is not None:
                        heading_num_map[pending_num] = u
                        pending_num = None
                continue
            # 图注
            if is_caption_head:
                if len(ls) == 1 and ls[0]["x0"] > lay["captionCenterX0"]:
                    r = ls[0]
                    cx = (r["x0"] + r["x1"]) / 2
                    add_unit("caption", [_slot_of(r, maxw=lay["captionMaxW"], align="center", cx=cx)], r["text"].strip())
                else:
                    add_unit("caption", [_slot_of(r, maxw=lay["pageRight"] - r["x0"]) for r in ls],
                             [r["text"] for r in ls])
                continue
            # 普通段落/脚注
            add_unit("para", [_slot_of(r, maxw=lay["pageRight"] - r["x0"]) for r in ls], [r["text"] for r in ls])

    # ---------------- 第一遍段落合并 ----------------
    out = []
    i = 0
    while i < len(units):
        u = units[i]
        if u["kind"] != "para" or u.get("forced"):
            out.append(u)
            i += 1
            continue
        cur = u
        while True:
            last = cur["slots"][-1]
            if last["x1"] < lay["fullLineX1"] or i + 1 >= len(units):
                break
            nxt = units[i + 1]
            if nxt["kind"] != "para" or nxt.get("forced"):
                break
            f = nxt["slots"][0]
            if round(f["sz"]) != round(last["sz"]):
                break
            if f["x0"] > lay["leftMarginMax"]:
                break
            if f["page"] == last["page"]:
                if f["base"] - last["base"] > lay["lineGapMax"]:
                    break
            else:
                if f["page"] != last["page"] + 1:
                    break
            cur["slots"].extend(nxt["slots"])
            cur["raw"].extend(nxt["raw"])
            cur["src"] = _join_lines(cur["raw"])
            i += 1
            if len(cur["slots"]) > lay["maxParagraphSlots"]:
                break
        out.append(cur)
        i += 1
    units = out

    # ---------------- 目录页 ----------------
    toc_head = None
    toc_rows = []
    for pg in sorted(TOC_PAGES):
        ls = [r for r in by_page.get(pg, []) if r["_i"] not in used]
        for r in ls:
            used.add(r["_i"])
        rows = collections.defaultdict(list)
        for r in ls:
            rows[round(r["base"] / 2.0) * 2].append(r)
        for y in sorted(rows):
            rs = sorted(rows[y], key=lambda r: r["x0"])
            if len(rs) == 1 and rs[0]["text"].strip() in ("Contents", "Table of Contents", "CONTENTS"):
                toc_head = rs[0]
                continue
            if len(rs) == 1 and rs[0]["base"] > lay["footerBaseMin"]:
                continue
            if len(rs) == 1 and rs[0]["x0"] >= lay["tocSkipRightX0"]:
                continue
            row_text = " ".join(r["text"].strip() for r in rs)
            m = re.match(pat["tocRow"], row_text)
            if not m:
                continue
            num = m.group(1)
            pm = re.search(r"(\d+)\s*$", row_text)
            pageno = pm.group(1) if pm else None
            toc_rows.append(dict(page=pg, y=round(rs[0]["base"], 1), num=num, pageno=pageno,
                                 bis=[r["_i"] for r in rs], align_page_right=lay["tocPageRight"],
                                 chapter=("." not in num)))

    # ---------------- 索引页 ----------------
    index_rows = []
    for pg in sorted(IDX_PAGES):
        for r in by_page.get(pg, []):
            used.add(r["_i"])
    for pg in sorted(IDX_PAGES):
        for r in by_page.get(pg, []):
            t = r["text"].strip()
            if t in ("Index", "INDEX"):
                add_unit("heading", [_slot_of(r, maxw=lay["pageRight"] - r["x0"])], t)
                continue
            if (re.fullmatch(r"\d+", t) and r["x0"] > lay["indexPageNumberX0"]
                    and r["base"] > lay["indexPageNumberBase"]):
                continue
            m = re.match(pat["indexRow"], t)
            term, refs = (m.group(1).strip(), m.group(2).strip()) if m else (t, "")
            index_rows.append(dict(page=pg, x0=r["x0"], x1=r["x1"], base=r["base"], term=term, refs=refs,
                                   col=("L" if r["x0"] < lay["indexColSplit"] else "R"),
                                   sub=(r["x0"] > lay["indexSubX0"]), bi=r["_i"]))

    if toc_head is not None:
        add_unit("heading", [_slot_of(toc_head, maxw=lay["pageRight"] - toc_head["x0"])], "Contents", toc_head=True)

    # 文件名等原样保留的表格单元
    keep_re = cfg.get("keepFileRe")
    if keep_re:
        for u in units:
            if u["kind"] == "cell" and re.match(keep_re, u["src"]):
                u["keep"] = True

    # ---------------- 赋 uid ----------------
    for i, u in enumerate(units):
        u["u"] = "u%04d" % (i + 1)
    uid_of = {id(u): u["u"] for u in units}
    for t in toc_rows:
        u = heading_num_map.get(t["num"])
        t["uid"] = uid_of.get(id(u)) if u is not None else None
    for i, r in enumerate(index_rows):
        r["u"] = "i%03d" % (i + 1)

    out_units = [dict(u=u["u"], kind=u["kind"], src=u["src"], raw=u["raw"], slots=u["slots"], zh="",
                      **({"keep": True} if u.get("keep") else {})) for u in units]
    return out_units, toc_rows, index_rows


# ---------------------------------------------------------------------------
# 3. 第二遍跨页续接合并（对应原 merge2.py；就地修改，dead 标记）
# ---------------------------------------------------------------------------

_TERM = set(".!?:\u201d\u2019)\"'")


def merge_second_pass(units, cfg):
    lay = cfg["layout"]
    page_units = collections.defaultdict(list)
    for i, u in enumerate(units):
        page_units[u["slots"][0]["page"]].append(i)
    alive = [True] * len(units)
    merges = []
    for i, u in enumerate(units):
        if not alive[i] or u["kind"] != "para":
            continue
        while True:
            last = u["slots"][-1]
            txt = u["raw"][-1].strip()
            if (last["x1"] < lay["fullLineX1"] or last["base"] < lay["merge2MinBase"]
                    or not txt or txt[-1] in _TERM or txt.endswith("\u00ac")):
                break
            if txt.endswith("-") and len(txt) > 1 and txt[-2].isalnum():
                break
            np = last["page"] + 1
            if np not in page_units:
                break
            cand = None
            abort = False
            for j in page_units[np]:
                if not alive[j] or j <= i:
                    continue
                v = units[j]
                s0 = v["slots"][0]
                if v["kind"] in ("heading", "chapterlabel"):
                    if last["sz"] >= lay["merge2AbortHeadingSz"]:
                        abort = True
                        break
                    continue
                if v["kind"] == "para":
                    if round(s0["sz"]) != round(last["sz"]):
                        continue
                    if s0["x0"] <= lay["leftMarginMax"]:
                        cand = j
                    else:
                        abort = True
                    break
            if cand is None or abort:
                break
            v = units[cand]
            alive[cand] = False
            v["dead"] = True
            u["slots"].extend(v["slots"])
            u["raw"].extend(v["raw"])
            u["src"] = _join_lines(u["raw"])
            merges.append([u["u"], v["u"], last["page"]])
    # 保留全部单元（被并入的标 dead=True），渲染/翻译时再过滤 dead/keep
    return units, merges


# ---------------------------------------------------------------------------
# 4. 准备：提取 → 单元化 → 合并 → payload
# ---------------------------------------------------------------------------

def _write_json(path, obj):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False)


def read_workdir_config(workdir):
    with open(os.path.join(workdir, "config.json"), "r", encoding="utf-8") as f:
        cfg = json.load(f)
    return deep_merge(DEFAULT_CONFIG, cfg)


def _safe_workdir_name(s):
    s = re.sub(r"[^A-Za-z0-9._-]+", "-", s).strip("-._")
    return s[:60] or "book"


def prepare(source, workdir, overrides=None, config_path=None):
    """完整准备阶段。返回摘要 dict；workdir 内写 config.json/lines.json/units.json/payloads。"""
    t0 = time.time()
    source = source_path(source)
    os.makedirs(workdir, exist_ok=True)
    cfg = load_config(overrides, config_path)
    cfg["source"] = source
    resolve_layout(cfg, source)

    # 分区：未指定则自动探测
    if cfg.get("pages") is None:
        det = autodetect_pages(source, cfg)
        det.pop("auto", None)
        cfg["pages"] = det
    cfg["pages"] = _norm_pages(cfg["pages"])
    _write_json(os.path.join(workdir, "config.json"), cfg)

    lines, npages = extract_lines(source, cfg)
    _write_json(os.path.join(workdir, "lines.json"), lines)

    # 等宽词表：没有就用源文自动生成（旧 workdir 若已有 mono_vocab.json 保留）
    vocab_path = os.path.join(workdir, "mono_vocab.json")
    if not os.path.isfile(vocab_path):
        _write_json(vocab_path, build_mono_vocab(lines))

    units, toc_rows, index_rows = build_units(lines, npages, cfg)
    out_units, merges = merge_second_pass(units, cfg)

    # payload 分批（按页边界切，每批 ≤ payloadChars 源字符）
    ch_limit = int(cfg["render"].get("payloadChars") or 9000)
    trans = [u for u in out_units if not u.get("dead") and not u.get("keep")]
    chunks = []
    cur = []
    cc = 0
    for u in trans:
        p = u["slots"][0]["page"]
        if cur and cc + len(u["src"]) > ch_limit and p != cur[-1]["slots"][0]["page"]:
            chunks.append(cur)
            cur = []
            cc = 0
        cur.append(u)
        cc += len(u["src"]) + 12
    if cur:
        chunks.append(cur)

    pdir = os.path.join(workdir, "payloads")
    os.makedirs(pdir, exist_ok=True)
    for old in glob.glob(os.path.join(pdir, "p*.txt")):
        try:
            os.remove(old)
        except OSError:
            pass
    batches = []
    for i, ch in enumerate(chunks):
        plines = []
        lastp = None
        for u in ch:
            p = u["slots"][0]["page"]
            if p != lastp:
                plines.append("### p%d" % p)
                lastp = p
            plines.append("%s: %s" % (u["u"], u["src"]))
        fname = "p%02d.txt" % (i + 1)
        with open(os.path.join(pdir, fname), "w", encoding="utf-8") as f:
            f.write("\n".join(plines))
        batches.append(dict(file="payloads/" + fname, units=[u["u"] for u in ch],
                            first=ch[0]["u"], last=ch[-1]["u"],
                            pages=[ch[0]["slots"][0]["page"], ch[-1]["slots"][-1]["page"]],
                            chars=sum(len(u["src"]) for u in ch)))
    # 索引 payload
    idx_lines = []
    lastp = None
    for r in index_rows:
        if r["page"] != lastp:
            idx_lines.append("### p%d" % r["page"])
            lastp = r["page"]
        idx_lines.append("%s: %s" % (r["u"], r["term"]))
    with open(os.path.join(pdir, "index.txt"), "w", encoding="utf-8") as f:
        f.write("\n".join(idx_lines))

    _write_json(os.path.join(workdir, "units.json"),
                dict(units=out_units, toc=toc_rows, index=index_rows, toc_head=[]))

    meta = dict(
        engineVersion=ENGINE_VERSION,
        source=source, pages=npages, createdAt=int(time.time()),
        counts=dict(units=len(out_units), translatable=len(trans),
                    dead=sum(1 for u in out_units if u.get("dead")),
                    keep=sum(1 for u in out_units if u.get("keep")),
                    toc=len(toc_rows), index=len(index_rows)),
        pagesPlan=cfg["pages"],
        batches=batches, indexFile="payloads/index.txt", indexCount=len(index_rows),
        merges=len(merges), elapsed=round(time.time() - t0, 2),
    )
    _write_json(os.path.join(workdir, "meta.json"), meta)
    return meta


# ---------------------------------------------------------------------------
# 5. 译文读取 / 状态
# ---------------------------------------------------------------------------

def load_zh(workdir):
    """读 zh/zh_*.txt -> ({id: text}, [bad lines])。"""
    zh = {}
    bad = []
    for fp in sorted(glob.glob(os.path.join(workdir, "zh", "zh_*.txt"))):
        with open(fp, "r", encoding="utf-8") as f:
            for no, ln in enumerate(f, 1):
                ln = ln.lstrip("\ufeff").rstrip("\r\n")
                if not ln.strip():
                    continue
                m = _ZH_LINE_RE.match(ln)
                if not m:
                    bad.append([os.path.basename(fp), no, ln[:60]])
                    continue
                zh[m.group(1)] = m.group(2).strip()
    return zh, bad


def status(workdir):
    """报告翻译进度：单元/批次/索引。"""
    units_doc = json.load(open(os.path.join(workdir, "units.json"), "r", encoding="utf-8"))
    meta = json.load(open(os.path.join(workdir, "meta.json"), "r", encoding="utf-8"))
    zh, bad = load_zh(workdir)
    trans = [u for u in units_doc["units"] if not u.get("dead") and not u.get("keep")]
    trans_ids = [u["u"] for u in trans]
    missing = [x for x in trans_ids if x not in zh]
    index_missing = [r["u"] for r in units_doc["index"] if r["u"] not in zh]
    vocab = set(json.load(open(os.path.join(workdir, "mono_vocab.json"), "r", encoding="utf-8"))) if os.path.isfile(os.path.join(workdir, "mono_vocab.json")) else set()

    batches = []
    for b in meta.get("batches", []):
        miss = [x for x in b["units"] if x not in zh]
        batches.append(dict(file=b["file"], first=b["first"], last=b["last"], pages=b["pages"],
                            units=len(b["units"]), missing=len(miss),
                            state="done" if not miss else ("none" if len(miss) == len(b["units"]) else "partial"),
                            missingSample=miss[:8]))
    unknown = sorted([k for k in zh if k.startswith("u") and k not in set(u["u"] for u in units_doc["units"])])[:20]
    return dict(
        workdir=workdir, total=len(trans_ids), translated=len(trans_ids) - len(missing),
        missing=len(missing), missingSample=missing[:30],
        indexTotal=len(units_doc["index"]), indexTranslated=len(units_doc["index"]) - len(index_missing),
        indexMissingSample=index_missing[:20],
        batches=batches, badLines=bad[:20], unknownIds=unknown, monoVocab=len(vocab),
        counts=meta.get("counts"),
    )


# ---------------------------------------------------------------------------
# 6. 渲染（对应原 render.py）
# ---------------------------------------------------------------------------

_FONT_CACHE = {}


def _font(path):
    key = str(path)
    if key not in _FONT_CACHE:
        _FONT_CACHE[key] = pymupdf.Font(fontfile=key)
    return _FONT_CACHE[key]


def _make_renderer(cfg, vocab):
    lay = cfg["layout"]
    rc = cfg["render"]
    fonts = {k: _font(v) for k, v in cfg["fonts"].items()}
    F_SONG = fonts["song"]
    F_HEI = fonts["hei"]
    F_DENG = fonts["deng"]
    F_MONO = fonts["mono"]
    MONO_SCALE = rc["monoScale"]
    sup_scale = rc["supScale"]
    sup_shift = rc["supShiftEm"]
    close_overflow = rc["closeOverflowEm"]
    page_right = lay["pageRight"]

    def tokenize(text):
        toks = []
        i, n = 0, len(text)
        while i < n:
            ch = text[i]
            if ch == " ":
                toks.append((" ", "space"))
                i += 1
            elif ch == "^" and i + 1 < n and text[i + 1].isdigit():
                j = i + 1
                while j < n and text[j].isdigit():
                    j += 1
                toks.append((text[i:j], "sup"))
                i = j
            elif ch.isascii() and ch in _LATIN_CHARS:
                j = i
                while j < n and text[j].isascii() and text[j] in _LATIN_CHARS:
                    j += 1
                toks.append((text[i:j], "latin"))
                i = j
            elif ch in _CJK_OPEN:
                toks.append((ch, "open"))
                i += 1
            elif ch in _CJK_CLOSE:
                toks.append((ch, "close"))
                i += 1
            else:
                toks.append((ch, "cjk"))
                i += 1
        out = []
        k = 0
        while k < len(toks):
            t, kd = toks[k]
            if kd == "open" and k + 1 < len(toks) and toks[k + 1][1] != "space":
                out.append((t + toks[k + 1][0], "cjk"))
                k += 2
            elif kd == "open":
                out.append((t, "cjk"))
                k += 1
            else:
                out.append((t, kd))
                k += 1
        return out

    def is_mono(tok):
        core = tok.rstrip(".,;:!?)]}")
        if any(ch in tok for ch in "_()[]{}<>*&|+=~"):
            return True
        if "->" in tok or ("/" in tok and "." in tok):
            return True
        if core.islower() and len(core) >= 2 and core in vocab:
            return True
        return False

    def _push_plain(segs, text, primary, allow_mono=True):
        for m in _SEG_RE.finditer(text):
            part = m.group(0)
            if allow_mono and part and part[0].isascii() and (part[0].isalnum() or part[0] == "_") and is_mono(part):
                segs.append([part, "mono", MONO_SCALE])
            else:
                if segs and segs[-1][1] == primary and segs[-1][2] == 1.0:
                    segs[-1][0] += part
                else:
                    segs.append([part, primary, 1.0])

    def run_segments(text, primary, allow_mono=True):
        segs = []
        plain = []
        for chunk in re.split(r"(\^\d+)", text):
            if not chunk:
                continue
            if _SUP_RE.fullmatch(chunk):
                if plain:
                    _push_plain(segs, "".join(plain), primary, allow_mono)
                    plain = []
                segs.append([_SUP_RE.fullmatch(chunk).group(1), primary + "^", sup_scale])
            else:
                plain.append(chunk)
        if plain:
            _push_plain(segs, "".join(plain), primary, allow_mono)
        return segs

    def text_width(text, primary, size, allow_mono=True):
        w = 0.0
        for sub, fk, rel in run_segments(text, primary, allow_mono):
            w += fonts[fk.rstrip("^")].text_length(sub, size * rel)
        return w

    def fill_line(toks, primary, size, limit):
        space_w = fonts[primary].text_length(" ", size)
        cur = []
        curw = 0.0
        pending = False
        while toks:
            tok, kind = toks[0]
            if kind == "space":
                toks.pop(0)
                if cur:
                    pending = True
                continue
            w = text_width(tok, primary, size)
            add = w + (space_w if (pending and cur) else 0)
            if cur and curw + add > limit:
                if kind == "close" and curw + add <= limit + size * close_overflow:
                    cur.append((" " if pending else "") + tok)
                    toks.pop(0)
                    pending = False
                    break
                break
            cur.append((" " if (pending and cur) else "") + tok)
            curw += add
            toks.pop(0)
            pending = False
        return "".join(cur)

    def wrap_text(text, primary, size, widths):
        toks = tokenize(text)
        lines = []
        for limit in widths:
            while toks and toks[0][1] == "space":
                toks.pop(0)
            if not toks:
                break
            lines.append(fill_line(toks, primary, size, limit))
        while toks and toks[0][1] == "space":
            toks.pop(0)
        return lines, len(toks) > 0

    def layout_lines(text, primary, base, widths):
        s = base
        floor = max(rc["lineMinAbs"], base * rc["lineMinRatio"])
        while True:
            lns, overflow = wrap_text(text, primary, s, widths)
            if not overflow:
                return s, lns
            if s <= floor:
                return s, lns
            s -= rc["widthStep"]

    def fit_size(text, primary, base, maxw, min_size=None, allow_mono=True):
        if min_size is None:
            min_size = rc["fitMin"]
        s = base
        while s > min_size and text_width(text, primary, s, allow_mono) > maxw:
            s -= rc["widthStep"]
        return s

    def draw_segments(tw, x, y, text, primary, size, allow_mono=True):
        cx = x
        for sub, fk, rel in run_segments(text, primary, allow_mono):
            if not sub:
                continue
            if fk.endswith("^"):
                base_f = fonts[fk[:-1]]
                tw.append((cx, y - size * sup_shift), sub, font=base_f, fontsize=size * rel)
                cx += base_f.text_length(sub, size * rel) + size * 0.08
            else:
                tw.append((cx, y), sub, font=fonts[fk], fontsize=size * rel)
                cx += fonts[fk].text_length(sub, size * rel)
        return cx

    def draw_line_with_marker(tw, x, y, text, primary, size):
        m = re.match(r"^\^(\d+)\s*(.*)$", text)
        if m:
            sup, rest = m.group(1), m.group(2)
            ss = size * sup_scale
            tw.append((x, y - size * sup_shift), sup, font=fonts[primary], fontsize=ss)
            x += F_SONG.text_length(sup, ss) + size * 0.18
            text = rest
        draw_segments(tw, x, y, text, primary, size)

    def dot_leader(tw, x0, x1, y, size=12.0):
        unit_txt = ". "
        wu = F_SONG.text_length(unit_txt, size)
        n = int((x1 - x0) / wu)
        if n > 0:
            tw.append((x0, y), unit_txt * n, font=F_SONG, fontsize=size)

    return dict(tokenize=tokenize, run_segments=run_segments, text_width=text_width,
                layout_lines=layout_lines, fit_size=fit_size, draw_segments=draw_segments,
                draw_line_with_marker=draw_line_with_marker,
                dot_leader=dot_leader, fonts=fonts, F_SONG=F_SONG, F_HEI=F_HEI,
                F_DENG=F_DENG, F_MONO=F_MONO, page_right=page_right)


def render_pdf(workdir, out_path=None, cfg=None, progress=None):
    """读 units/lines/zh 重建 PDF。out_path 默认 workdir/translated.pdf。返回统计。"""
    t0 = time.time()
    if cfg is None:
        cfg = read_workdir_config(workdir)
    if out_path is None:
        out_path = os.path.join(workdir, "translated.pdf")
    source = cfg.get("source")
    if not source or not os.path.isfile(source):
        source = os.path.join(workdir, "source.pdf")
    if not os.path.isfile(source):
        raise FileNotFoundError("找不到源 PDF（config.source）：" + str(source))

    d = json.load(open(os.path.join(workdir, "units.json"), "r", encoding="utf-8"))
    lines = json.load(open(os.path.join(workdir, "lines.json"), "r", encoding="utf-8"))
    vocab_path = os.path.join(workdir, "mono_vocab.json")
    vocab = set(json.load(open(vocab_path, "r", encoding="utf-8"))) if os.path.isfile(vocab_path) else set()
    zh, bad = load_zh(workdir)

    R = _make_renderer(cfg, vocab)
    text_width = R["text_width"]
    layout_lines = R["layout_lines"]
    draw_segments = R["draw_segments"]
    fit_size = R["fit_size"]
    F_SONG, F_HEI = R["F_SONG"], R["F_HEI"]
    rc = cfg["render"]
    lay = cfg["layout"]

    src = pymupdf.open(source)
    doc = pymupdf.open()
    doc.insert_pdf(src)

    red = {}
    draws = {}

    def add_redact(page, rect):
        red.setdefault(page - 1, []).append(pymupdf.Rect(rect))

    def rect_of_line(bi, pad=None):
        if pad is None:
            pad = rc["redactPad"]
        r = lines[bi]
        return pymupdf.Rect(r["x0"] - pad, r["y0"] - pad, r["x1"] + pad, r["y1"] + pad)

    UNITS = [u for u in d["units"] if not u.get("dead") and not u.get("keep")]

    missing = []
    for u in UNITS:
        zh_text = zh.get(u["u"], "")
        if not zh_text or zh_text == u["src"]:
            if not zh_text:
                missing.append(u["u"])
            continue
        kind = u["kind"]
        slots = u["slots"]
        if kind in ("heading", "chapterlabel", "title"):
            primary = "hei"
        elif kind == "label":
            primary = "deng"
        else:
            primary = "song"
        base = slots[0]["sz"]
        widths = [s.get("maxw", R["page_right"] - s["x0"]) for s in slots]
        s, lns = layout_lines(zh_text, primary, base, widths)
        for s_slot in slots:
            add_redact(s_slot["page"], rect_of_line(s_slot["bi"]))
        bypage = {}
        for i, ln in enumerate(lns):
            if i >= len(slots) or not ln:
                continue
            bypage.setdefault(slots[i]["page"], []).append((i, ln))
        for pg, items in bypage.items():
            def f(tw, items=items, slots=slots, s=s, primary=primary):
                for i, ln in items:
                    sl = slots[i]
                    x = sl["x0"]
                    if sl.get("align") == "center":
                        w = text_width(ln, primary, s)
                        x = sl.get("cx", (sl["x0"] + sl["x1"]) / 2) - w / 2
                    if i == 0:
                        R["draw_line_with_marker"](tw, x, sl["base"], ln, primary, s)
                    else:
                        draw_segments(tw, x, sl["base"], ln, primary, s)
            draws.setdefault(pg - 1, []).append(f)

    # ---------- 目录 ----------
    toc_cfg = rc["toc"]
    if toc_cfg.get("enabled", True) and d.get("toc"):
        uid2zh = {u["u"]: zh.get(u["u"], "") for u in d["units"]}
        _un = d["units"]
        _chap_title = {}
        for _i, _u in enumerate(_un):
            if _u.get("kind") == "chapterlabel" and not _u.get("dead"):
                _j = _i + 1
                while _j < len(_un) and (_un[_j].get("dead") or _un[_j].get("keep")):
                    _j += 1
                if _j < len(_un):
                    _chap_title[_u["u"]] = _un[_j]["u"]
        for row in d["toc"]:
            ch_uid = _chap_title.get(row["uid"], row["uid"]) if row.get("chapter") else row.get("uid")
            zh_title = uid2zh.get(ch_uid, "")
            if not zh_title:
                continue
            pg = row["page"]
            for bi in row["bis"]:
                add_redact(pg, rect_of_line(bi))
            y = row["y"]
            chapter = bool(row.get("chapter"))
            num = row["num"]
            num_x = toc_cfg["chapterNumX"] if chapter else toc_cfg["sectionNumX"]
            title_x = toc_cfg["chapterTitleX"] if chapter else toc_cfg["sectionTitleX"]
            title_limit = (toc_cfg["pageRight"] - title_x) if chapter else (toc_cfg["sectionLimit"] - title_x)
            pageno = row.get("pageno") or ""
            fs = toc_cfg["fontSize"]

            def f(tw, y=y, num=num, zh_text=zh_title, num_x=num_x, title_x=title_x, chapter=chapter,
                  title_limit=title_limit, pageno=pageno, fs=fs):
                if chapter:
                    draw_segments(tw, num_x, y, num, "hei", fs)
                    ts = fit_size(zh_text, "hei", fs, title_limit - toc_cfg["titleGap"], toc_cfg["fitMin"], allow_mono=False)
                    draw_segments(tw, title_x, y, zh_text, "hei", ts, allow_mono=False)
                    if pageno:
                        w = F_HEI.text_length(pageno, fs)
                        tw.append((toc_cfg["pageRight"] - w, y), pageno, font=F_HEI, fontsize=fs)
                    return
                draw_segments(tw, num_x, y, num, "song", fs)
                ts = fit_size(zh_text, "song", fs, title_limit - toc_cfg["titleGap"], toc_cfg["fitMin"])
                endx = draw_segments(tw, title_x, y, zh_text, "song", ts)
                R["dot_leader"](tw, endx + toc_cfg["leaderGap"], toc_cfg["sectionLimit"], y)
                if pageno:
                    w = F_SONG.text_length(pageno, fs)
                    tw.append((toc_cfg["pageRight"] - w, y), pageno, font=F_SONG, fontsize=fs)
            draws.setdefault(pg - 1, []).append(f)

    # ---------- 索引 ----------
    idx_cfg = rc["index"]
    if idx_cfg.get("enabled", True):
        for row in d.get("index", []):
            zh_term = zh.get(row["u"], "")
            if not zh_term or zh_term == row["term"]:
                continue
            refs = (row.get("refs") or "").strip()
            if refs.startswith(","):
                refs = "，" + refs[1:].lstrip()
            newtext = "%s（%s）%s" % (row["term"], zh_term, refs)
            limit = (idx_cfg["leftLimit"] if row["col"] == "L" else idx_cfg["rightLimit"]) - row["x0"]
            fs = idx_cfg["fontSize"]
            s = fit_size(newtext, "song", fs, limit, idx_cfg["fitMin"], allow_mono=False)
            add_redact(row["page"], rect_of_line(row["bi"]))

            def f(tw, r=row, newtext=newtext, s=s):
                draw_segments(tw, r["x0"], r["base"], newtext, "song", s, allow_mono=False)
            draws.setdefault(row["page"] - 1, []).append(f)

    # ---------- 执行 ----------
    for pi in range(doc.page_count):
        pg = doc[pi]
        if pi in red:
            for rct in red[pi]:
                pg.add_redact_annot(rct, fill=False)
            pg.apply_redactions(images=pymupdf.PDF_REDACT_IMAGE_NONE,
                                graphics=pymupdf.PDF_REDACT_LINE_ART_NONE,
                                text=pymupdf.PDF_REDACT_TEXT_REMOVE)
        if pi in draws:
            tw = pymupdf.TextWriter(pg.rect, color=(0, 0, 0))
            for f in draws[pi]:
                f(tw)
            tw.write_text(pg, color=(0, 0, 0))

    try:
        doc.subset_fonts(verbose=False)
    except Exception as e:  # noqa: BLE001
        if progress:
            progress("subset_fonts skipped: %s" % e)
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    doc.save(out_path, garbage=4, deflate=True)
    npages_out = doc.page_count
    doc.close()
    src.close()
    return dict(out=out_path, size=os.path.getsize(out_path), missing=missing,
                badLines=bad[:20], pages=npages_out, elapsed=round(time.time() - t0, 2))


# ---------------------------------------------------------------------------
# 7. 校验
# ---------------------------------------------------------------------------

def verify(workdir, out_path=None, preview_pages=None, cfg=None):
    """校验输出与源：页数/页面盒/缺译/异常比例，可选样张 PNG。"""
    if cfg is None:
        cfg = read_workdir_config(workdir)
    source = cfg.get("source")
    if not source or not os.path.isfile(source):
        source = os.path.join(workdir, "source.pdf")
    if out_path is None:
        out_path = os.path.join(workdir, "translated.pdf")
    if not os.path.isfile(out_path):
        raise FileNotFoundError("找不到输出 PDF：" + out_path)
    if not os.path.isfile(source):
        raise FileNotFoundError("找不到源 PDF：" + str(source))

    src = pymupdf.open(source)
    out = pymupdf.open(out_path)
    report = dict(out=out_path, pages_src=src.page_count, pages_out=out.page_count,
                  pages_ok=(src.page_count == out.page_count), boxes_ok=True, box_diff=[])
    for i in range(min(src.page_count, out.page_count)):
        a, b = tuple(src[i].rect), tuple(out[i].rect)
        if a != b:
            report["boxes_ok"] = False
            report["box_diff"].append([i + 1, a, b])

    units_doc = json.load(open(os.path.join(workdir, "units.json"), "r", encoding="utf-8"))
    zh, bad = load_zh(workdir)
    trans = [u for u in units_doc["units"] if not u.get("dead") and not u.get("keep")]
    missing = [u["u"] for u in trans if not zh.get(u["u"])]
    idx_missing = [r["u"] for r in units_doc["index"] if not zh.get(r["u"])]
    unknown = sorted([k for k in zh if k.startswith("u") and k not in set(u["u"] for u in units_doc["units"])])
    short_zh = []
    for u in trans:
        z = zh.get(u["u"], "")
        # 只对长段落提示“疑似漏译”，短标题中英字符数差异大不报警
        if z and len(u["src"]) >= 40 and len(z) < len(u["src"]) * 0.25:
            short_zh.append([u["u"], len(u["src"]), len(z)])
    report.update(
        translated=len(trans) - len(missing), translatable=len(trans),
        missing=missing, missing_index=idx_missing, bad_lines=bad[:20],
        unknown_ids=unknown[:20], suspicious_short=short_zh[:20],
    )

    # 样张
    previews = []
    if preview_pages:
        pdir = os.path.join(workdir, "preview")
        os.makedirs(pdir, exist_ok=True)
        for p in preview_pages:
            try:
                p = int(p)
            except (TypeError, ValueError):
                continue
            if p < 1 or p > out.page_count:
                continue
            pix = out[p - 1].get_pixmap(dpi=110)
            fp = os.path.join(pdir, "page-%03d.png" % p)
            pix.save(fp)
            previews.append(fp)
    report["previews"] = previews
    src.close()
    out.close()
    return report


# ---------------------------------------------------------------------------
# 汇总摘要（给 MCP 工具返回可读文本用）
# ---------------------------------------------------------------------------

def probe(source, cfg=None):
    """探查 PDF 并给出自动分区建议（不写文件）。"""
    cfg = cfg or load_config()
    source = source_path(source)
    doc = pymupdf.open(source)
    npages = doc.page_count
    info = []
    text_pages = 0
    total_chars = 0
    total_lines = 0
    rect0 = tuple(doc[0].rect) if npages else None
    for i, pg in enumerate(doc):
        txt = pg.get_text("text") or ""
        n = len(txt.strip())
        total_chars += n
        if n >= 20:
            text_pages += 1
        info.append(n)
    doc.close()
    det = autodetect_pages(source, cfg)
    return dict(source=source, pages=npages, page_rect=list(rect0) if rect0 else None,
                text_pages=text_pages, total_chars=total_chars,
                auto_pages=det,
                suggested_workdir=_safe_workdir_name(Path(source).stem))


def main(argv=None):
    ap = argparse.ArgumentParser(description="pdf-line-translate engine CLI")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("probe")
    p.add_argument("--source", required=True)
    p.add_argument("--config")
    p = sub.add_parser("prepare")
    p.add_argument("--source", required=True)
    p.add_argument("--workdir", required=True)
    p.add_argument("--config")
    p = sub.add_parser("render")
    p.add_argument("--workdir", required=True)
    p.add_argument("--out")
    p = sub.add_parser("verify")
    p.add_argument("--workdir", required=True)
    p.add_argument("--out")
    p.add_argument("--preview", default="")
    p = sub.add_parser("status")
    p.add_argument("--workdir", required=True)
    args = ap.parse_args(argv)

    if args.cmd == "probe":
        cfg = load_config(config_path=args.config)
        print(json.dumps(probe(args.source, cfg), ensure_ascii=False, indent=1))
    elif args.cmd == "prepare":
        cfg = load_config(config_path=args.config)
        meta = prepare(args.source, args.workdir, overrides=cfg)
        print(json.dumps(meta, ensure_ascii=False, indent=1))
    elif args.cmd == "render":
        r = render_pdf(args.workdir, args.out)
        print(json.dumps(r, ensure_ascii=False, indent=1))
    elif args.cmd == "verify":
        pv = [int(x) for x in args.preview.split(",") if x.strip()] if args.preview else None
        r = verify(args.workdir, args.out, pv)
        print(json.dumps(r, ensure_ascii=False, indent=1))
    elif args.cmd == "status":
        print(json.dumps(status(args.workdir), ensure_ascii=False, indent=1))


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:  # noqa: BLE001
        pass
    main()
