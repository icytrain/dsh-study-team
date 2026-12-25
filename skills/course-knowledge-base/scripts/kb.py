#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""Maintain the document index of a course knowledge base and run self-checks.

Usage:
    uv run --no-project kb.py index  --kb <workspace>/knowledge_base
    uv run --no-project kb.py verify --kb <workspace>/knowledge_base
    uv run --no-project kb.py rebuild --kb <workspace>/knowledge_base

`index` rewrites only the "文档" table of index.md from _extract/*.json, keeping
the summary and keyword cells of rows that already exist and leaving every other
line (including the topic section) untouched. `verify` reports the checks of the
skill's self-check list and exits non-zero on errors. `rebuild` empties an
existing knowledge base so it can be built from scratch; it refuses directories
that do not look like a knowledge base.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import sys
from datetime import date
from pathlib import Path

ANCHOR = re.compile(r"[（(]\s*第\s*(\d+)\s*(页|张|块)\s*[）)]")
LINK = re.compile(r"\]\(([^)\s]+)\)")
UNIT_BY_TYPE = {".pdf": "页", ".pptx": "张", ".docx": "块"}
OWNED = ("README.md", "index.md", "notes", "_extract")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)


def load_entries(kb: Path) -> dict[str, dict]:
    entries: dict[str, dict] = {}
    for jf in sorted((kb / "_extract").glob("*.json")):
        try:
            data = json.loads(jf.read_text(encoding="utf-8"))
        except Exception:
            continue
        if isinstance(data, dict) and isinstance(data.get("slug"), str):
            entries[data["slug"]] = data
    return entries


def parse_frontmatter(text: str) -> dict[str, str]:
    if not text.startswith("---"):
        return {}
    end = text.find("\n---", 3)
    if end < 0:
        return {}
    fm: dict[str, str] = {}
    for line in text[3:end].splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            fm[k.strip()] = v.strip().strip('"').strip("'")
    return fm


# ---------------------------------------------------------------------------
# index
# ---------------------------------------------------------------------------


def split_row(line: str) -> list[str]:
    cells = line.strip().strip("|").split("|")
    return [c.strip() for c in cells]


DOCS_HEADER = "| 文档 | 一句话概括 | 关键词 | 页/张 | 来源文件 | 更新时间 |"


def render_index(kb: Path, index_text: str | None, entries: dict[str, dict]) -> str:
    """Return the new index.md content with the document table regenerated."""
    if index_text is None:
        index_text = (Path(__file__).resolve().parent.parent / "assets" / "index-template.md").read_text(
            encoding="utf-8"
        )

    # Keep what was written for rows that already exist.
    kept: dict[str, list[str]] = {}
    in_docs = False
    start: int | None = None
    end: int | None = None
    lines = index_text.split("\n")
    for i, line in enumerate(lines):
        if line.startswith("## ") and "文档" in line:
            in_docs = True
            continue
        if in_docs and line.startswith("## "):
            if start is not None and end is None:
                end = i
            in_docs = False
            continue
        if in_docs and line.strip() == DOCS_HEADER:
            start = i
            continue
        if in_docs and start is not None and line.startswith("|"):
            cells = split_row(line)
            if len(cells) == 6 and set(cells[0]) != {"-"}:
                m = LINK.search(cells[0])
                if m:
                    slug = Path(m.group(1).split("#")[0]).stem
                    kept[slug] = cells
    if start is None:
        raise SystemExit('index.md 中找不到「## 文档」表（表头应为：' + DOCS_HEADER + "）")
    if end is None:
        end = len(lines)
        while end > start and not lines[end - 1].strip():
            end -= 1

    rows = [DOCS_HEADER, "| --- | --- | --- | --- | --- |"]
    for slug, meta in sorted(entries.items(), key=lambda kv: kv[1].get("source_file", "")):
        old = kept.get(slug)
        summary = old[1] if old and old[1] != "（待填写）" else "（待填写）"
        keywords = old[2] if old and old[2] != "（待填写）" else "（待填写）"
        title = str(meta.get("title") or slug).replace("|", "\\|")
        src = Path(str(meta.get("source_file") or "")).name.replace("|", "\\|")
        units = f"{meta.get('units', 0)} {meta.get('unit', '')}".strip()
        rows.append(f"| [{title}](notes/{slug}.md) | {summary} | {keywords} | {units} | `{src}` | {meta.get('extracted_at', '')[:10]} |")

    out = lines[:start] + rows + [""]
    tail = lines[end:]
    while tail and not tail[0].strip():
        tail.pop(0)
    return "\n".join(out + tail).rstrip("\n") + "\n"


def cmd_index(kb: Path) -> int:
    index = kb / "index.md"
    text = render_index(kb, index.read_text(encoding="utf-8") if index.exists() else None, load_entries(kb))
    write_text(index, text)
    print(f"已更新文档表：{index}")
    return 0


# ---------------------------------------------------------------------------
# verify
# ---------------------------------------------------------------------------


def verify(kb: Path) -> tuple[list[str], list[str]]:
    """Run the self-check list. Returns (errors, warnings)."""
    errors: list[str] = []
    warnings: list[str] = []
    name = kb.resolve().name.casefold()
    if name != "knowledge_base":
        warnings.append(f"目录名不是 knowledge_base：{kb}（仅当学习者明确指定位置时才可接受）")

    entries = load_entries(kb)
    if not entries:
        return ["_extract 中没有元数据（知识库为空或不是 v2 格式）"], warnings
    slugs = list(entries)

    index_text = (kb / "index.md").read_text(encoding="utf-8") if (kb / "index.md").exists() else ""
    if not index_text:
        errors.append("index.md 不存在")
    docs_rows = [split_row(l) for l in index_text.split("\n") if l.startswith("|") and "](notes/" in l]
    doc_slugs = [Path(LINK.search(r[0]).group(1).split("#")[0]).stem for r in docs_rows if LINK.search(r[0])]
    for slug in slugs:
        if doc_slugs.count(slug) == 0:
            errors.append(f"index.md 文档表缺少 {slug}（运行 kb.py index）")
        elif doc_slugs.count(slug) > 1:
            errors.append(f"index.md 文档表存在 {slug} 的重复行")
    for slug in doc_slugs:
        if slug not in entries:
            errors.append(f"index.md 文档表引用了不存在的 {slug}")

    visible = re.sub(r"<!--.*?-->", "", index_text, flags=re.S)
    for target in {m.group(1) for m in LINK.finditer(visible)}:
        if re.match(r"^[a-z]+://", target):
            continue
        if not (kb / target.split("#")[0]).exists():
            errors.append(f"index.md 链接目标不存在：{target}")
    if "## 主题速查" not in index_text:
        warnings.append("index.md 没有「主题速查」小节")
    elif not any("](notes/" in l for l in index_text.split("## 主题速查")[-1].splitlines()):
        warnings.append("index.md「主题速查」没有指向笔记的入口")

    for slug, meta in entries.items():
        unit = UNIT_BY_TYPE.get("." + str(meta.get("source_type", "")), None)
        extract_md, note = kb / "_extract" / f"{slug}.md", kb / "notes" / f"{slug}.md"
        for label, p in (("提取稿", extract_md), ("笔记", note), ("元数据", kb / "_extract" / f"{slug}.json")):
            if not p.is_file() or not p.read_text(encoding="utf-8").strip():
                errors.append(f"{slug}：{label}不存在或为空")
        if not extract_md.is_file():
            continue
        extract_text = extract_md.read_text(encoding="utf-8")
        if meta.get("sha256") not in extract_text:
            errors.append(f"{slug}：提取稿中的 SHA-256 与元数据不一致，请重新提取")

        src = Path(str(meta.get("source_file", "")))
        if not src.is_file():
            warnings.append(f"{slug}：来源文件已不存在（增量模式保留笔记）")
        else:
            try:
                if sha256_file(src) != meta.get("sha256"):
                    errors.append(f"{slug}：来源文件内容已变化，请重新提取并更新笔记")
            except OSError as exc:
                warnings.append(f"{slug}：无法读取来源文件（{exc}）")

        if not note.is_file():
            continue
        note_text = note.read_text(encoding="utf-8")
        fm = parse_frontmatter(note_text)
        for key in ("title", "source_file", "source_type", "units", "unit", "source_sha256", "updated", "tags"):
            if not fm.get(key):
                errors.append(f"{slug}：笔记 frontmatter 缺少 {key}")
        if fm.get("source_sha256") and fm["source_sha256"] != meta.get("sha256"):
            errors.append(f"{slug}：笔记的 source_sha256 与当前提取不一致")
        if fm.get("units") and str(fm["units"]).strip() != str(meta.get("units")):
            errors.append(f"{slug}：笔记 frontmatter 的 units（{fm['units']}）与提取（{meta.get('units')}）不一致")
        body = note_text.split("\n---", 1)[-1] if note_text.startswith("---") else note_text
        if len(body.strip()) < 200:
            errors.append(f"{slug}：笔记正文过短（{len(body.strip())} 字符）")

        cited = sorted({int(m.group(1)) for m in ANCHOR.finditer(body) if unit is None or m.group(2) == unit})
        total = int(meta.get("units") or 0)
        if unit and total:
            if not cited:
                errors.append(f"{slug}：笔记没有任何（第 N {unit}）锚点")
            else:
                bad = [n for n in cited if n < 1 or n > total]
                if bad:
                    errors.append(f"{slug}：笔记锚点超出范围 {bad}（共 {total} {unit}）")
                if cited[0] != 1:
                    warnings.append(f"{slug}：笔记未引用第 1 {unit}（覆盖起点）")
                if cited[-1] != total:
                    errors.append(f"{slug}：笔记未覆盖到第 {total} {unit}（最后引用第 {cited[-1]} {unit}）")
        if "## 缺口与不确定处" not in note_text:
            warnings.append(f"{slug}：笔记没有「缺口与不确定处」小节")
        pending = meta.get("visual_review") or []
        if pending and not meta.get("visual_images"):
            warnings.append(f"{slug}：有 {len(pending)} 处需看图但未导出图片，需查看原文件或记录缺口")

        ext_body = extract_text.split("\n\n", 1)[-1]
        plain = re.sub(r"\s+", "", body)
        if len(plain) > 0.9 * len(re.sub(r"\s+", "", ext_body)) and unit != "块":
            warnings.append(f"{slug}：笔记长度接近提取稿，请确认是整理而非逐字复制")
        for line in body.splitlines():
            s = line.strip()
            if s.startswith("## 第 ") and re.match(r"## 第 \d+ (页|张)", s):
                errors.append(f"{slug}：笔记含提取稿式标题「{s}」，疑似直接复制 _extract")
                break

    # Incremental safety: notes without metadata are orphaned but never deleted automatically.
    for nf in sorted((kb / "notes").glob("*.md")) if (kb / "notes").exists() else []:
        if nf.stem not in entries:
            warnings.append(f"notes/{nf.name} 没有对应的提取元数据（不自动删除，请人工确认）")
    return errors, warnings


def cmd_verify(kb: Path) -> int:
    errors, warnings = verify(kb)
    for w in warnings:
        print(f"[提醒] {w}")
    for e in errors:
        print(f"[错误] {e}")
    print(f"自检：{len(errors)} 个错误，{len(warnings)} 个提醒。")
    return 1 if errors else 0


# ---------------------------------------------------------------------------
# rebuild
# ---------------------------------------------------------------------------


def looks_like_kb(kb: Path) -> bool:
    if not kb.exists():
        return True
    present = {p.name for p in kb.iterdir()}
    if not present:
        return True
    if {"_extract", "index.md"} <= present:
        return True
    return kb.resolve().name.casefold() == "knowledge_base" and present <= set(OWNED)


def cmd_rebuild(kb: Path) -> int:
    kb = kb.expanduser().resolve()
    if kb.name.casefold() == "workspace" or kb.parent == kb:
        print(f"[拒绝] {kb} 不像知识库输出目录")
        return 2
    if not looks_like_kb(kb):
        print(f"[拒绝] {kb} 不是知识库目录（应只包含 {', '.join(OWNED)}）")
        return 2
    if kb.exists():
        for name in OWNED:
            target = kb / name
            if target.is_dir():
                shutil.rmtree(target)
            elif target.exists():
                target.unlink()
    print(f"已清空知识库：{kb}")
    return 0


def main(argv: list[str] | None = None) -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
    except Exception:
        pass
    parser = argparse.ArgumentParser(description="知识库索引维护与自检")
    parser.add_argument("command", choices=("index", "verify", "rebuild"))
    parser.add_argument("--kb", required=True, help="知识库目录，通常为 <工作区根>/knowledge_base")
    args = parser.parse_args(argv)
    kb = Path(args.kb).expanduser()
    if args.command == "index":
        return cmd_index(kb)
    if args.command == "verify":
        return cmd_verify(kb)
    return cmd_rebuild(kb)


if __name__ == "__main__":
    raise SystemExit(main())
