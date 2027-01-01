# -*- coding: utf-8 -*-
"""
把 pdf-line-translate 技能安装到 MiniBrowser（复制文件 + 改 agent-config.json）。

做的事：
  1) 复制 SKILL.md / engine / configs 到 <userData>/AgentSkills/pdf-line-translate/
     （userData 默认 %APPDATA%/MiniBrowser；engine/ 里是 MCP server 与翻译引擎）
  2) 备份 agent-config.json，然后：
     - enabledSkills 里加上 pdf-line-translate
     - mcpServers 里写入/更新 id=pdf-translate 的 stdio server 配置
  3) 打印结果；若 MiniBrowser 正在运行，需要重启后生效

用法：
  python install.py                 # 安装到默认 userData，并改配置
  python install.py --no-config     # 只复制技能文件，不碰 agent-config.json
  python install.py --userdata DIR  # 指定其它 userData 目录（测试用）
  python install.py --python EXE    # 指定运行 MCP server 的 python（默认当前解释器）
  python install.py --dry-run       # 只打印将要做什么
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import time
from pathlib import Path

SKILL_ID = "pdf-line-translate"
SERVER_ID = "pdf-translate"
SRC_DIR = Path(__file__).resolve().parent
COPY_ITEMS = ["SKILL.md", "engine", "configs", "README.md"]


def default_userdata():
    appdata = os.environ.get("APPDATA")
    if not appdata:
        raise SystemExit("找不到 APPDATA 环境变量，请用 --userdata 指定 MiniBrowser 的 userData 目录")
    return Path(appdata) / "MiniBrowser"


def ignore_pycache(_dir, names):
    return [n for n in names if n == "__pycache__" or n.endswith((".pyc", ".pyo"))]


def copy_skill(dst_root: Path, dry: bool):
    dst_root.mkdir(parents=True, exist_ok=True)
    for item in COPY_ITEMS:
        src = SRC_DIR / item
        if not src.exists():
            continue
        dst = dst_root / item
        if src.is_dir():
            if dry:
                print("  [dry] 复制目录 %s -> %s" % (src, dst))
                continue
            shutil.copytree(src, dst, dirs_exist_ok=True, ignore=ignore_pycache)
        else:
            if dry:
                print("  [dry] 复制文件 %s -> %s" % (src, dst))
                continue
            shutil.copy2(src, dst)


def update_agent_config(userdata: Path, skill_dir: Path, python_exe: str, dry: bool):
    cfg_path = userdata / "agent-config.json"
    if cfg_path.exists():
        raw = json.loads(cfg_path.read_text(encoding="utf-8"))
    else:
        raw = {}

    workspace = raw.get("workspaceRoot") or str(userdata / "AgentWorkspace")

    enabled = raw.get("enabledSkills")
    if not isinstance(enabled, list):
        enabled = []
    if SKILL_ID not in enabled:
        enabled.append(SKILL_ID)
    raw["enabledSkills"] = enabled

    servers = raw.get("mcpServers")
    if not isinstance(servers, list):
        servers = []
    engine_dir = skill_dir / "engine"
    entry = {
        "id": SERVER_ID,
        "command": python_exe,
        "args": [str(engine_dir / "mcp_server.py")],
        "env": {
            "PYTHONIOENCODING": "utf-8",
            "PYTHONUTF8": "1",
            "MB_AGENT_WORKSPACE": workspace,
        },
        "cwd": str(engine_dir),
        "enabled": True,
    }
    replaced = False
    for i, s in enumerate(servers):
        if isinstance(s, dict) and str(s.get("id") or "") == SERVER_ID:
            servers[i] = entry
            replaced = True
            break
    if not replaced:
        servers.append(entry)
    raw["mcpServers"] = servers

    if dry:
        print("  [dry] 将更新 %s：enabledSkills += %s；mcpServers[%s] = %s" % (
            cfg_path, SKILL_ID, SERVER_ID, json.dumps(entry, ensure_ascii=False)))
        return

    if cfg_path.exists():
        backup = cfg_path.with_name(cfg_path.name + ".bak-" + time.strftime("%Y%m%d-%H%M%S"))
        shutil.copy2(cfg_path, backup)
        print("  已备份配置：%s" % backup)

    tmp = cfg_path.with_name(cfg_path.name + ".tmp")
    tmp.write_text(json.dumps(raw, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, cfg_path)
    print("  已更新配置：%s" % cfg_path)


def main(argv=None):
    ap = argparse.ArgumentParser(description="安装 pdf-line-translate 技能到 MiniBrowser")
    ap.add_argument("--userdata", default="", help="MiniBrowser userData 目录（默认 %%APPDATA%%/MiniBrowser）")
    ap.add_argument("--python", dest="python_exe", default=sys.executable, help="MCP server 用的 python 解释器")
    ap.add_argument("--no-config", action="store_true", help="只复制技能文件，不改 agent-config.json")
    ap.add_argument("--dry-run", action="store_true", help="只打印，不落盘")
    args = ap.parse_args(argv)

    userdata = Path(args.userdata) if args.userdata else default_userdata()
    skill_dir = userdata / "AgentSkills" / SKILL_ID
    print("源目录：%s" % SRC_DIR)
    print("目标技能目录：%s" % skill_dir)
    print("python：%s" % args.python_exe)

    copy_skill(skill_dir, args.dry_run)
    print("技能文件%s。" % ("将复制（dry-run）" if args.dry_run else "已复制"))

    if not args.no_config:
        update_agent_config(userdata, skill_dir, args.python_exe, args.dry_run)
        print("智能体配置%s。" % ("将更新（dry-run）" if args.dry_run else "已更新"))
    else:
        print("跳过 agent-config.json（--no-config）：需手动在智能体设置里启用技能并添加 MCP server。")

    print("\n下一步：重启 MiniBrowser 使配置生效。")
    print("  侧边栏智能体 → 设置：应能看到技能「PDF 逐行对照翻译」已启用、MCP server「pdf-translate」已连接。")
    print("  然后打开一个英文 PDF，对智能体说「按 PDF 逐行对照翻译技能，把这本书翻译成中文」。")


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:  # noqa: BLE001
        pass
    main()
