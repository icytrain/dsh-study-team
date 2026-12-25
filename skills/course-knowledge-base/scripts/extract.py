#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "pymupdf>=1.24",
#   "python-pptx>=1.0",
#   "python-docx>=1.1",
#   "openpyxl>=3.1",
# ]
# ///
"""Extract course material text with page/slide/block anchors into a knowledge base.

Usage:
    uv run --no-project extract.py <file-or-dir> [...] --kb <workspace>/knowledge_base

The knowledge base holds one notes/<slug>.md, _extract/<slug>.md and
_extract/<slug>.json per source document. Extraction is incremental: a source
whose path and sha256 match an existing entry is skipped unless --force is given.

PDFs are read with PyMuPDF (pymupdf). PowerPoint, Word, and Excel files
are read with python-pptx, python-docx, and openpyxl.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import sys
import unicodedata
from dataclasses import dataclass, field
from datetime import date, datetime, time
from pathlib import Path

SUPPORTED = {".pdf", ".pptx", ".docx", ".xlsx"}
SCHEMA = 2
SKIP_DIRS = {"knowledge_base", ".study-scratch"}
LOW_TEXT_THRESHOLD = 20

_CTRL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_WS = re.compile(r"\s+")
_MULTI_BLANK = re.compile(r"\n{3,}")
_PIPE = re.compile(r"\|")


@dataclass
class Extract:
    title: str
    body: str
    units: int
    unit: str
    warnings: list[str] = field(default_factory=list)
    visual_review: list[int] = field(default_factory=list)
    visual_images: list[str] = field(default_factory=list)
    doc_metadata: dict = field(default_factory=dict)


def eprint(*args, **kwargs) -> None:
    print(*args, **kwargs)


def clean_inline(value: object) -> str:
    """Collapse all whitespace (including line breaks) into single spaces."""
    if value is None:
        return ""
    text = str(value).replace("\u00a0", " ").replace("\u200b", "")
    text = _CTRL.sub("", text)
    return _WS.sub(" ", text).strip()


def clean_block(value: object) -> str:
    """Normalize a multi-line text block without destroying its line structure."""
    if value is None:
        return ""
    text = str(value)
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\x0b", "\n")
    text = text.replace("\u00a0", " ").replace("\u200b", "")
    text = _CTRL.sub("", text)
    lines = [line.rstrip() for line in text.split("\n")]
    text = "\n".join(lines)
    text = _MULTI_BLANK.sub("\n\n", text)
    return text.strip()


def cell_text(value: object) -> str:
    """Make a value safe for one Markdown table cell."""
    text = clean_inline(value)
    return _PIPE.sub(r"\|", text)


def visible_len(text: str) -> int:
    return len(_WS.sub("", text))


def markdown_table(rows: list[list[object]]) -> str:
    """Render rows as a Markdown table. The first row is treated as header."""
    if not rows:
        return ""
    cleaned = [[clean_inline(c) for c in row] for row in rows]
    while cleaned and not any(c for c in cleaned[-1]):
        cleaned.pop()
    if not cleaned:
        return ""
    width = max(len(row) for row in cleaned)
    if width == 0:
        return ""
    cleaned = [row + [""] * (width - len(row)) for row in cleaned]
    header = cleaned[0]
    out = [
        "| " + " | ".join(cell_text(c) for c in header) + " |",
        "| " + " | ".join(["---"] * width) + " |",
    ]
    for row in cleaned[1:]:
        out.append("| " + " | ".join(cell_text(c) for c in row) + " |")
    return "\n".join(out)


def slugify(text: str, max_len: int = 72) -> str:
    s = unicodedata.normalize("NFKC", text).strip()
    s = _WS.sub("-", s)
    s = re.sub(r"[^\w\u4e00-\u9fff-]+", "-", s, flags=re.UNICODE)
    s = re.sub(r"-+", "-", s).strip("-_ .")
    if len(s) > max_len:
        s = s[:max_len].rstrip("-_ ")
    return s or "document"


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


def read_existing(out_dir: Path) -> tuple[dict[str, dict], set[str]]:
    """Map an existing source path to its metadata record, and collect used slugs."""
    by_source: dict[str, dict] = {}
    used: set[str] = set()
    if not out_dir.exists():
        return by_source, used
    for jf in sorted(out_dir.glob("*.json")):
        try:
            data = json.loads(jf.read_text(encoding="utf-8"))
        except Exception as exc:
            raise RuntimeError(f"无法读取既有元数据 {jf}：{exc}；请检查或全量重建") from exc
        if not isinstance(data, dict):
            raise RuntimeError(f"既有元数据 {jf} 不是 JSON 对象；请检查或全量重建")
        if data.get("schema") != SCHEMA:
            raise RuntimeError(
                f"既有元数据 {jf} 不是 v2（schema={data.get('schema')!r}）；"
                "不迁移旧知识库，请删除后全量重建"
            )
        slug = data.get("slug")
        if not isinstance(slug, str) or not slug:
            raise RuntimeError(f"既有元数据 {jf} 缺少有效 slug；请检查或全量重建")
        used.add(slug.casefold())
        src = data.get("source_file")
        if isinstance(src, str) and src:
            try:
                key = str(Path(src).resolve()).casefold()
            except Exception:
                key = src.casefold()
            by_source[key] = data  # type: ignore[assignment]
    for mf in out_dir.glob("*.md"):
        used.add(mf.stem.casefold())
    return by_source, used


def expand_inputs(raw_inputs: list[str]) -> tuple[list[Path], list[tuple[str, str]]]:
    files: list[Path] = []
    problems: list[tuple[str, str]] = []
    seen: set[str] = set()
    for raw in raw_inputs:
        p = Path(raw).expanduser()
        if not p.exists():
            problems.append((raw, "路径不存在"))
            continue
        p = p.resolve()
        if p.is_dir():
            found = 0
            for f in sorted(p.rglob("*")):
                if not f.is_file():
                    continue
                parts = {part.casefold() for part in f.parts}
                if parts & SKIP_DIRS:
                    continue
                if f.name.startswith(".") or f.name.startswith("~$"):
                    continue
                if f.suffix.lower() not in SUPPORTED:
                    continue
                key = str(f.resolve()).casefold()
                if key not in seen:
                    seen.add(key)
                    files.append(f.resolve())
                found += 1
            if found == 0:
                problems.append((raw, "目录中没有受支持的 .pdf/.pptx/.docx/.xlsx 文件"))
        elif p.is_file():
            if p.suffix.lower() in SUPPORTED:
                key = str(p).casefold()
                if key not in seen:
                    seen.add(key)
                    files.append(p)
            else:
                problems.append((raw, f"不支持的文件类型 {p.suffix or '(无扩展名)'}"))
        else:
            problems.append((raw, "不是普通文件或目录"))
    return files, problems


# ---------------------------------------------------------------------------
# PDF (PyMuPDF)
# ---------------------------------------------------------------------------


def extract_pdf(path: Path, slug: str, out_dir: Path, args) -> Extract:
    import pymupdf

    doc = pymupdf.open(str(path))
    try:
        if doc.needs_pass:
            raise RuntimeError("PDF 已加密，需要密码才能读取")
        page_count = doc.page_count
        raw_meta = doc.metadata or {}
        doc_meta = {k: clean_inline(v) for k, v in raw_meta.items() if isinstance(v, str) and v.strip()}
        title = doc_meta.get("title") or path.stem

        try:
            toc = doc.get_toc(simple=True) or []
        except Exception:
            toc = []

        warnings: list[str] = []
        visual: list[int] = []
        visual_images: list[str] = []
        parts: list[str] = []

        for i in range(page_count):
            page = doc.load_page(i)
            text = clean_block(page.get_text("text", sort=True) or "")
            parts.append(f"## 第 {i + 1} 页\n\n" + (text if text else "（本页没有可提取的文字）"))

            if visible_len(text) < LOW_TEXT_THRESHOLD:
                visual.append(i + 1)
                if args.images == "auto":
                    rel = f"images/{slug}/pdf-page-{i + 1:04d}.png"
                    dest = out_dir / rel
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    try:
                        pix = page.get_pixmap(dpi=args.dpi)
                        pix.save(str(dest))
                        visual_images.append(rel)
                        parts.append(f"![第 {i + 1} 页图像]({rel})")
                    except Exception as exc:  # pragma: no cover - unusual PDF internals
                        warnings.append(f"第 {i + 1} 页渲染图片失败：{exc}")

        if page_count == 0:
            warnings.append("PDF 没有页面")
        if visual:
            warnings.append(
                "文字过少（<%d 字符）的页：%s；可能是扫描/图片页，请查看对应页图或原文件"
                % (LOW_TEXT_THRESHOLD, "、".join(map(str, visual)))
            )
        if toc:
            lines = ["## 书签目录", ""]
            for item in toc:
                if len(item) >= 3:
                    level, heading, pg = item[0], clean_inline(item[1]), item[2]
                    lines.append(f"{'  ' * max(int(level) - 1, 0)}- {heading}（第 {pg} 页）")
            parts.insert(0, "\n".join(lines))

        body = "\n\n".join(parts).strip()
        return Extract(
            title=title,
            body=body,
            units=page_count,
            unit="页",
            warnings=warnings,
            visual_review=visual,
            visual_images=visual_images,
            doc_metadata=doc_meta,
        )
    finally:
        doc.close()


# ---------------------------------------------------------------------------
# PowerPoint (python-pptx)
# ---------------------------------------------------------------------------


def _iter_shapes(shapes, group_type):
    for shape in shapes:
        try:
            is_group = shape.shape_type == group_type
        except Exception:
            is_group = False
        if is_group:
            try:
                yield from _iter_shapes(shape.shapes, group_type)
            except Exception:
                continue
        else:
            yield shape


def _chart_text(chart) -> str:
    """Best-effort chart description (title, categories, series values)."""
    lines: list[str] = []
    try:
        has_title = bool(chart.has_title)
    except Exception:
        has_title = False
    title = ""
    if has_title:
        try:
            title = clean_inline(chart.chart_title.text_frame.text)
        except Exception:
            title = ""
    lines.append("[图表" + (f"：{title}" if title else "") + "]")

    categories: list[str] = []
    try:
        cats = chart.plots[0].categories
        categories = [clean_inline(c) for c in list(cats)[:40]]
    except Exception:
        categories = []
    if categories:
        lines.append("类别：" + "、".join(categories))

    try:
        series_collection = chart.series
    except Exception:
        series_collection = []
    for series in list(series_collection)[:12]:
        try:
            name = clean_inline(series.name) or "未命名系列"
        except Exception:
            name = "未命名系列"
        try:
            vals = list(series.values)[:40]
            shown = "、".join("" if v is None else f"{v:g}" if isinstance(v, float) else str(v) for v in vals)
        except Exception:
            shown = "（无法读取数值）"
        lines.append(f"- 系列「{name}」：{shown}")
    return "\n".join(lines)


def extract_pptx(path: Path, slug: str, out_dir: Path, args) -> Extract:
    from pptx import Presentation
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    prs = Presentation(str(path))
    slides = list(prs.slides)
    props = prs.core_properties
    doc_meta: dict = {}
    for attr in ("title", "subject", "author", "last_modified_by", "created", "modified"):
        try:
            val = getattr(props, attr)
        except Exception:
            val = None
        if val:
            doc_meta[attr] = clean_inline(val)
    title = doc_meta.get("title") or path.stem

    warnings: list[str] = []
    visual: list[int] = []
    visual_images: list[str] = []
    parts: list[str] = []

    for n, slide in enumerate(slides, start=1):
        title_shape = None
        try:
            title_shape = slide.shapes.title
        except Exception:
            title_shape = None

        slide_title = ""
        if title_shape is not None:
            try:
                slide_title = clean_inline(title_shape.text_frame.text)
            except Exception:
                slide_title = ""

        parts.append(f"## 第 {n} 张" + (f" — {slide_title}" if slide_title else ""))

        body_parts: list[str] = []
        text_chars = 0
        picture_count = 0
        chart_count = 0
        table_count = 0

        for shape in _iter_shapes(slide.shapes, MSO_SHAPE_TYPE.GROUP):
            if title_shape is not None and getattr(shape, "shape_id", None) == getattr(title_shape, "shape_id", None):
                continue

            try:
                has_text_frame = bool(shape.has_text_frame)
            except Exception:
                has_text_frame = False

            if has_text_frame:
                try:
                    paragraphs = list(shape.text_frame.paragraphs)
                except Exception:
                    paragraphs = []
                bullet_lines: list[str] = []
                for para in paragraphs:
                    try:
                        text = clean_inline(para.text)
                    except Exception:
                        text = ""
                    if not text:
                        continue
                    level = getattr(para, "level", 0) or 0
                    level = min(int(level), 5)
                    bullet_lines.append("  " * level + "- " + text)
                if bullet_lines:
                    body_parts.append("\n".join(bullet_lines))
                    text_chars += sum(visible_len(line) for line in bullet_lines)
                continue

            try:
                has_table = bool(shape.has_table)
            except Exception:
                has_table = False
            if has_table:
                try:
                    rows = [[cell.text for cell in row.cells] for row in shape.table.rows]
                except Exception:
                    rows = []
                if rows:
                    table_text = markdown_table(rows)
                    body_parts.append(table_text)
                    text_chars += visible_len(table_text)
                    table_count += 1
                continue

            try:
                has_chart = bool(shape.has_chart)
            except Exception:
                has_chart = False
            if has_chart:
                try:
                    chart_text = _chart_text(shape.chart)
                except Exception:
                    chart_text = "[图表]（无法读取图表数据）"
                body_parts.append(chart_text)
                text_chars += visible_len(chart_text)
                chart_count += 1
                continue

            try:
                is_picture = shape.shape_type == MSO_SHAPE_TYPE.PICTURE
            except Exception:
                is_picture = False
            if is_picture:
                picture_count += 1
                alt = ""
                try:
                    nv = getattr(shape._element, "nvPicPr", None)
                    cprops = getattr(nv, "cNvPr", None) if nv is not None else None
                    if cprops is not None:
                        alt = clean_inline(cprops.get("descr") or "")
                except Exception:
                    alt = ""
                if alt:
                    body_parts.append(f"[图片：{alt}]")

        # Catch text that the shape API did not expose (SmartArt, chart labels, ...).
        try:
            collected = (slide_title + "\n" if slide_title else "") + "\n".join(body_parts)
            extras: list[str] = []
            seen_extra: set[str] = set()
            for node in slide._element.xpath(".//a:t"):
                val = clean_inline(node.text)
                if not val or val in seen_extra:
                    continue
                if val in collected:
                    continue
                seen_extra.add(val)
                extras.append(val)
            if extras:
                body_parts.append("### 其他文本（XML 补充）\n\n" + "\n".join("- " + x for x in extras))
                text_chars += sum(visible_len(x) for x in extras)
        except Exception:
            pass

        try:
            has_notes = bool(slide.has_notes_slide)
        except Exception:
            has_notes = False
        if has_notes:
            try:
                notes = clean_block(slide.notes_slide.notes_text_frame.text)
            except Exception:
                notes = ""
            if notes:
                body_parts.append("### 讲者备注\n\n" + notes)

        is_hidden = False
        try:
            is_hidden = slide._element.get("show") == "0"
        except Exception:
            pass
        if is_hidden:
            parts[-1] += "（隐藏）"

        needs_visual = chart_count > 0 or (picture_count > 0 and text_chars < 30)
        if needs_visual:
            visual.append(n)
            if args.images == "auto" and picture_count > 0:
                try:
                    pic_index = 0
                    for shape in _iter_shapes(slide.shapes, MSO_SHAPE_TYPE.GROUP):
                        try:
                            is_picture = shape.shape_type == MSO_SHAPE_TYPE.PICTURE
                        except Exception:
                            is_picture = False
                        if not is_picture:
                            continue
                        pic_index += 1
                        try:
                            image = shape.image
                            ext = (image.ext or "png").lower()
                            rel = f"images/{slug}/pptx-slide-{n:04d}-{pic_index}.{ext}"
                            dest = out_dir / rel
                            dest.parent.mkdir(parents=True, exist_ok=True)
                            with open(dest, "wb") as fh:
                                fh.write(image.blob)
                            visual_images.append(rel)
                        except Exception:
                            continue
                except Exception:
                    pass

        if body_parts:
            parts.append("\n\n".join(body_parts))

        if n in visual:
            note = "> 本张文字过少或含图表/图片，建议查看原幻灯片。"
            links = [rel for rel in visual_images if Path(rel).name.startswith(f"pptx-slide-{n:04d}-")]
            if links:
                note += "\n>\n> " + " ".join(f"![第 {n} 张图片]({rel})" for rel in links)
            parts.append(note)

    if not slides:
        warnings.append("演示文稿没有幻灯片")
    if visual:
        warnings.append(
            "需查看图片/图表的张：%s（文字过少或含图表/图片）" % "、".join(map(str, visual))
        )

    body = "\n\n".join(parts).strip()
    return Extract(
        title=title,
        body=body,
        units=len(slides),
        unit="张",
        warnings=warnings,
        visual_review=visual,
        visual_images=visual_images,
        doc_metadata=doc_meta,
    )


# ---------------------------------------------------------------------------
# Word (python-docx)
# ---------------------------------------------------------------------------


def _docx_heading_level(paragraph) -> int:
    try:
        name = paragraph.style.name or ""
    except Exception:
        name = ""
    low = name.lower()
    if "heading" in low or "标题" in name:
        m = re.search(r"(\d+)", name)
        return int(m.group(1)) if m else 1
    return 0


def extract_docx(path: Path, slug: str, out_dir: Path, args) -> Extract:
    from docx import Document
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    doc = Document(str(path))
    props = doc.core_properties
    doc_meta: dict = {}
    for attr in ("title", "subject", "author", "last_modified_by", "created", "modified"):
        try:
            val = getattr(props, attr)
        except Exception:
            val = None
        if val:
            doc_meta[attr] = clean_inline(val)

    warnings: list[str] = []
    parts: list[str] = []
    blocks = 0
    first_heading = ""
    total_chars = 0

    try:
        content = list(doc.iter_inner_content())
    except Exception:
        content = list(doc.paragraphs) + list(doc.tables)

    for block in content:
        if isinstance(block, Paragraph):
            text = clean_inline(block.text)
            if not text:
                continue
            blocks += 1
            parts.append(f"【第 {blocks} 块】")
            level = _docx_heading_level(block)
            if level:
                parts.append("#" * min(level + 1, 6) + " " + text)
                if not first_heading:
                    first_heading = text
            else:
                prefix = ""
                try:
                    sname = (block.style.name or "").lower()
                except Exception:
                    sname = ""
                if "list bullet" in sname or "列表项目符号" in sname:
                    prefix = "- "
                parts.append(prefix + text)
            total_chars += visible_len(text)
        elif isinstance(block, Table):
            rows = [[cell.text for cell in row.cells] for row in block.rows]
            table_text = markdown_table(rows)
            if table_text:
                blocks += 1
                parts.append(f"【第 {blocks} 块】")
                parts.append(table_text)
                total_chars += visible_len(table_text)

    try:
        n_images = len(doc.inline_shapes)
    except Exception:
        n_images = 0
    if n_images:
        warnings.append(
            f"文档含 {n_images} 个内嵌图片/图形，文本提取未涵盖图片内容；"
            "必要时按 office skill 用 document_render 渲染后查看，并在笔记中记录"
        )
        visual_review = list(range(1, blocks + 1)) if blocks else []
    else:
        visual_review = []

    if not parts:
        warnings.append("没有提取到文字内容")

    title = doc_meta.get("title") or first_heading or path.stem
    body = "\n\n".join(parts).strip()
    return Extract(
        title=title,
        body=body,
        units=blocks,
        unit="块",
        warnings=warnings,
        visual_review=visual_review,
        visual_images=[],
        doc_metadata=doc_meta,
    )


# ---------------------------------------------------------------------------
# Excel (openpyxl)
# ---------------------------------------------------------------------------


def _fmt_cell(value: object, formula: object = None) -> str:
    if value is None:
        if isinstance(formula, str) and formula.startswith("="):
            return formula
        return ""
    if isinstance(value, bool):
        rendered = "TRUE" if value else "FALSE"
    elif isinstance(value, (datetime, date, time)):
        try:
            rendered = value.isoformat(sep=" ") if isinstance(value, datetime) else value.isoformat()
        except Exception:
            rendered = str(value)
    elif isinstance(value, float):
        if value.is_integer():
            rendered = str(int(value))
        else:
            rendered = f"{value:.10g}"
    else:
        rendered = str(value)
    if isinstance(formula, str) and formula.startswith("="):
        return f"{rendered}（{formula}）"
    return rendered


def extract_xlsx(path: Path, slug: str, out_dir: Path, args) -> Extract:
    from itertools import zip_longest

    from openpyxl import load_workbook
    from openpyxl.utils import get_column_letter

    wb = load_workbook(filename=str(path), read_only=True, data_only=True)
    wb_f = None
    try:
        wb_f = load_workbook(filename=str(path), read_only=True, data_only=False)
    except Exception:
        wb_f = None

    row_limit = args.xlsx_rows
    col_limit = args.xlsx_cols
    warnings: list[str] = []
    parts: list[str] = []
    total_chars = 0
    sheetnames: list[str] = []

    title = path.stem
    try:
        if wb.properties and wb.properties.title:
            title = clean_inline(wb.properties.title) or title
    except Exception:
        pass

    try:
        sheetnames = list(wb.sheetnames)
        for ws in wb.worksheets:
            wsf = None
            if wb_f is not None and ws.title in wb_f.sheetnames:
                wsf = wb_f[ws.title]
            max_r = ws.max_row or 0
            max_c = ws.max_column or 0
            shown_r = min(max_r, row_limit) if max_r and row_limit > 0 else max_r
            shown_c = min(max_c, col_limit) if max_c and col_limit > 0 else max_c

            header = ["行"] + [get_column_letter(i) for i in range(1, shown_c + 1)]
            table_rows: list[list[str]] = [header]
            row_values = ws.iter_rows(min_row=1, max_row=shown_r, max_col=shown_c, values_only=True)
            if wsf is not None:
                formula_values = wsf.iter_rows(min_row=1, max_row=shown_r, max_col=shown_c, values_only=True)
                paired = zip_longest(row_values, formula_values, fillvalue=None)
            else:
                paired = ((r, None) for r in row_values)

            for r_idx, (row, frow) in enumerate(paired, start=1):
                row = tuple(row or ())
                frow = tuple(frow or ())
                vals: list[str] = []
                any_value = False
                for c_idx in range(shown_c):
                    val = row[c_idx] if c_idx < len(row) else None
                    formula = frow[c_idx] if c_idx < len(frow) else None
                    rendered = _fmt_cell(val, formula)
                    if rendered.strip():
                        any_value = True
                    vals.append(rendered)
                if not any_value:
                    continue
                table_rows.append([str(r_idx)] + vals)

            heading = f"## 工作表：{ws.title}"
            if getattr(ws, "sheet_state", "visible") != "visible":
                heading += "（隐藏）"
            size_bits = []
            if max_r:
                size_bits.append(f"{max_r} 行")
            if max_c:
                size_bits.append(f"{max_c} 列")
            section = heading + "\n\n" + (f"（{' × '.join(size_bits)}）\n\n" if size_bits else "")
            if len(table_rows) <= 1:
                section += "（该工作表没有提取到非空单元格）"
            else:
                rendered_table = markdown_table(table_rows)
                section += rendered_table
                total_chars += visible_len(rendered_table)
            parts.append(section)

            if max_r and row_limit > 0 and max_r > row_limit:
                warnings.append(f'工作表“{ws.title}”共 {max_r} 行，只提取了前 {row_limit} 行')
            if max_c and col_limit > 0 and max_c > col_limit:
                warnings.append(f'工作表“{ws.title}”共 {max_c} 列，只提取了前 {col_limit} 列（到 {get_column_letter(col_limit)} 列）')

        if not sheetnames:
            warnings.append("工作簿没有工作表")
    finally:
        wb.close()
        if wb_f is not None:
            wb_f.close()

    body = "\n\n".join(parts).strip()
    return Extract(
        title=title,
        body=body,
        units=len(sheetnames),
        unit="个工作表",
        warnings=warnings,
        visual_review=[],
        visual_images=[],
        doc_metadata={"sheetnames": sheetnames},
    )


# ---------------------------------------------------------------------------
# Orchestration
# ---------------------------------------------------------------------------


def build_markdown_header(
    *, title: str, path: Path, ext: str, units: int, unit: str, sha: str, now: str
) -> str:
    return "\n".join(
        [
            f"# 原文提取：{title}",
            "",
            f"- 源文件：`{path}`",
            f"- 源类型：{ext}",
            f"- 规模：{units} {unit}",
            f"- SHA-256：`{sha}`",
            f"- 提取时间：{now}",
            "",
            "> 脚本直接提取的原文（带页码锚点），供整理和核对；不是最终笔记。",
        ]
    )


def extract_one(path: Path, slug: str, out_dir: Path, args) -> tuple[Extract, str, str]:
    """Extract one file. Returns (result, sha256, timestamp)."""
    ext = path.suffix.lower()[1:]
    now = datetime.now().astimezone().isoformat(timespec="seconds")
    sha = sha256_file(path)
    if ext == "pdf":
        result = extract_pdf(path, slug, out_dir, args)
    elif ext == "pptx":
        result = extract_pptx(path, slug, out_dir, args)
    elif ext == "docx":
        result = extract_docx(path, slug, out_dir, args)
    elif ext == "xlsx":
        result = extract_xlsx(path, slug, out_dir, args)
    else:
        raise RuntimeError(f"不支持的类型 {ext}")
    return result, sha, now


def write_entry(path: Path, slug: str, out_dir: Path, result: Extract, sha: str, now: str) -> dict:
    ext = path.suffix.lower()[1:]
    title = clean_inline(result.title) or path.stem
    header = build_markdown_header(
        title=title, path=path, ext=ext, units=result.units, unit=result.unit, sha=sha, now=now
    )
    body = header + "\n\n" + result.body
    if result.warnings or result.visual_review:
        tips = ["## 提取提示", ""]
        for w in result.warnings:
            tips.append(f"- {w}")
        body += "\n\n" + "\n".join(tips)
    body += "\n"
    write_text(out_dir / f"{slug}.md", body)

    meta = {
        "schema": SCHEMA,
        "slug": slug,
        "source_file": str(path),
        "source_type": ext,
        "title": title,
        "units": result.units,
        "unit": result.unit,
        "chars": visible_len(result.body),
        "sha256": sha,
        "size_bytes": path.stat().st_size,
        "extracted_at": now,
        "extract_md": f"{slug}.md",
        "warnings": result.warnings,
        "visual_review": result.visual_review,
        "visual_images": result.visual_images,
        "doc_metadata": result.doc_metadata,
    }
    write_text(out_dir / f"{slug}.json", json.dumps(meta, ensure_ascii=False, indent=2) + "\n")
    return meta


def main(argv: list[str] | None = None) -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
    except Exception:
        pass

    parser = argparse.ArgumentParser(
        description=(
            "提取 PDF / PPTX / DOCX / XLSX 的原文（带页码/张号/块号锚点），"
            "写入工作区统一知识库的 _extract 目录；来源未变化的文档默认跳过。"
        )
    )
    parser.add_argument("inputs", nargs="+", help="源文件或目录（目录会递归查找受支持的文件）")
    parser.add_argument("--kb", required=True, help="知识库目录，通常为 <工作区根>/knowledge_base")
    parser.add_argument(
        "--force",
        action="store_true",
        help="即使来源路径与 sha256 未变也重新提取（笔记仍需重新整理）",
    )
    parser.add_argument(
        "--images",
        choices=("auto", "never"),
        default="auto",
        help="auto=为文字过少的页/含图片的幻灯片导出图片；never=不导出图片",
    )
    parser.add_argument("--dpi", type=int, default=110, help="PDF 页图渲染 DPI（默认 110）")
    parser.add_argument("--xlsx-rows", type=int, default=0, help="每个工作表最多提取的行数；0=全部（默认）")
    parser.add_argument("--xlsx-cols", type=int, default=0, help="每个工作表最多提取的列数；0=全部（默认）")
    args = parser.parse_args(argv)

    kb_dir = Path(args.kb).expanduser().resolve()
    out_dir = kb_dir / "_extract"
    out_dir.mkdir(parents=True, exist_ok=True)
    notes_dir = kb_dir / "notes"

    files, problems = expand_inputs(args.inputs)
    for raw, why in problems:
        eprint(f"[失败] {raw}: {why}")

    try:
        by_source, used = read_existing(out_dir)
    except Exception as exc:
        print(f"[失败] {exc}")
        return 1
    failures = len(problems)
    succeeded = 0
    skipped = 0

    for path in files:
        key = str(path).casefold()
        record = by_source.get(key)
        if not record:
            base = slugify(path.stem)
            slug = base
            i = 2
            while slug.casefold() in used:
                slug = f"{base}-{i}"
                i += 1
            used.add(slug.casefold())
        else:
            slug = record["slug"]

        try:
            if record and not args.force:
                sha = sha256_file(path)
                unchanged = (
                    sha == record.get("sha256")
                    and (out_dir / f"{slug}.md").is_file()
                    and (out_dir / f"{slug}.json").is_file()
                )
                note_ok = (notes_dir / f"{slug}.md").is_file()
                if unchanged and note_ok:
                    skipped += 1
                    print(f"[跳过] {path.name} -> {slug}（来源未变化，笔记已存在）")
                    continue
                if unchanged and not note_ok:
                    print(f"[待整理] {path.name} -> {slug}（提取稿已是最新，但笔记不存在）")
                    skipped += 1
                    continue
                if not unchanged:
                    print(f"[已更新] {path.name} 的内容发生变化，沿用 slug {slug} 重新提取")

            # Stale page images from an earlier extraction must not survive.
            shutil.rmtree(out_dir / "images" / slug, ignore_errors=True)
            result, sha, now = extract_one(path, slug, out_dir, args)
            write_entry(path, slug, out_dir, result, sha, now)
            succeeded += 1
            print(
                f"[成功] {path.name} -> {slug} "
                f"({result.units} {result.unit}, {visible_len(result.body):,} 字符)"
                + (f"，需看图 {len(result.visual_review)} 处" if result.visual_review else "")
            )
            for w in result.warnings:
                print(f"  - {w}")
        except Exception as exc:
            failures += 1
            print(f"[失败] {path}: {type(exc).__name__}: {exc}")

    print("")
    print(f"知识库：{kb_dir}")
    print(f"完成：成功 {succeeded} 个，跳过 {skipped} 个，失败 {failures} 个。")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
