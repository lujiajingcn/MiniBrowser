#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从 ECDICT 全量 CSV 抽取高频词，生成 MiniBrowser 用的精简离线词库。

用法：
    python tools/build-dictionary-data.py <ecdict.csv 路径> <输出 JSON 路径>

设计要点（与 AudioBook 的 DictionaryManager 约定保持一致）：
  * sw = strip-word = 去掉所有非字母数字字符 + 转小写；查询必须走 sw。
  * translation 里的 "\\n" 是字面量两字符，不是真换行，UI 侧负责转换。
  * 一个 sw 可能对应多个 word（大小写/连字符撞车），全部保留。
  * 只收「高频/权威/考试」词：collins>0 或 oxford>0 或 tag 命中考试集合，
    这样 2 万词覆盖阅读场景绝大多数词，体积远小于 55MB 全量库。
"""
import csv
import json
import sys

csv.field_size_limit(1 << 30)

EXAM_TAGS = {"gre", "toefl", "cet6", "cet4", "ielts", "ky", "gk", "zk"}


def strip_word(s):
    return "".join(ch for ch in s if ch.isalnum()).lower()


def to_int(s):
    s = (s or "").strip()
    if not s:
        return 0
    try:
        return int(s)
    except ValueError:
        return 0


def main():
    if len(sys.argv) != 3:
        print("usage: build-dictionary-data.py <ecdict.csv> <out.json>", file=sys.stderr)
        sys.exit(2)
    src, dst = sys.argv[1], sys.argv[2]

    words = []
    seen = set()
    with open(src, encoding="utf-8", newline="") as f:
        reader = csv.reader(f)
        next(reader, None)  # header
        for row in reader:
            if len(row) < 13:
                continue
            word = row[0].strip()
            phonetic = (row[1] or "").strip()
            translation = (row[3] or "").strip()
            collins = to_int(row[5])
            oxford = to_int(row[6])
            tag = (row[7] or "").strip()
            exchange = (row[10] or "").strip()
            if not word or not translation:
                continue
            tags = set(tag.split()) if tag else set()
            if not (collins > 0 or oxford > 0 or (tags & EXAM_TAGS)):
                continue
            # 跳过纯短语/多词条目（交给 AI 兜底），只要单个词或带连字符/撇号的词
            if " " in word:
                continue
            sw = strip_word(word)
            if not sw:
                continue
            key = (sw, word.lower())
            if key in seen:
                continue
            seen.add(key)
            words.append({
                "w": word,
                "s": sw,
                "p": phonetic,
                "t": translation,
                "c": collins,
                "o": oxford,
                "g": ",".join(sorted(tags & EXAM_TAGS)),
                "x": exchange,
            })

    words.sort(key=lambda it: (-(it["c"] * 10 + it["o"] * 20), it["w"]))
    with open(dst, "w", encoding="utf-8") as f:
        json.dump({"version": 1, "count": len(words), "words": words}, f, ensure_ascii=False, separators=(",", ":"))
    import os
    print("words=%d bytes=%d" % (len(words), os.path.getsize(dst)))


if __name__ == "__main__":
    main()
