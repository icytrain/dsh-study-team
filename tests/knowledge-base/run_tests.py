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
"""Tests for skills/course-knowledge-base.

Run from the repository root:
    uv run --no-project tests/knowledge-base/run_tests.py
"""

from __future__ import annotations

import io
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
SKILL = HERE.parent.parent / "skills" / "course-knowledge-base"
sys.path.insert(0, str(SKILL / "scripts"))
sys.dont_write_bytecode = True  # keep __pycache__ out of the packaged skill directory

import extract  # noqa: E402
import kb  # noqa: E402

NOTE_ANCHOR = {
    ".pdf": "- 定义与结论（第 {i} 页）",
    ".pptx": "- 定义与结论（第 {i} 张）",
    ".docx": "- 定义与结论（第 {i} 块）",
}
NAMES = {".pdf": "讲义.pdf", ".pptx": "课件.pptx", ".docx": "笔记.docx", ".xlsx": "成绩.xlsx"}
UNITS = {".pdf": 3, ".pptx": 3, ".docx": 10, ".xlsx": 2}
UNIT = {".pdf": "页", ".pptx": "张", ".docx": "块", ".xlsx": "个工作表"}


def make_pdf(path: Path, pages: int = 3, title: str = "Fixture PDF") -> None:
    import pymupdf

    doc = pymupdf.open()
    for i in range(pages):
        page = doc.new_page()
        if i == pages - 1:  # last page is a scanned image: no text
            continue
        page.insert_text((72, 100), f"Chapter {i + 1}: definition and theorem statement", fontsize=14)
        page.insert_text((72, 130), "The quick brown fox jumps over the lazy dog again and again.", fontsize=11)
    doc.set_metadata({"title": title})
    doc.save(str(path))
    doc.close()


def make_pptx(path: Path, slides: int = 3) -> None:
    from pptx import Presentation

    prs = Presentation()
    for i in range(slides):
        slide = prs.slides.add_slide(prs.slide_layouts[1])
        slide.shapes.title.text = f"Topic {i + 1}"
        slide.placeholders[1].text = f"Point A of slide {i + 1}\nPoint B with formula O(n log n)"
    prs.core_properties.title = "Fixture Deck"
    prs.save(str(path))


def make_docx(path: Path, sections: int = 5) -> None:
    from docx import Document

    doc = Document()
    for i in range(sections):
        doc.add_heading(f"Section {i + 1}", level=1)
        doc.add_paragraph(f"Paragraph text of section {i + 1} explaining the concept in detail.")
    doc.core_properties.title = "Fixture Notes"
    doc.save(str(path))


def make_xlsx(path: Path) -> None:
    from openpyxl import Workbook

    wb = Workbook()
    ws = wb.active
    ws.title = "成绩"
    ws.append(["姓名", "分数", "是否通过"])
    ws.append(["甲", 90, "=B2>=60"])
    ws.append(["乙", 50, "=B3>=60"])
    ws2 = wb.create_sheet("大纲")
    ws2.append(["周", "主题"])
    ws2.append([1, "Intro"])
    wb.properties.title = "Fixture Workbook"
    wb.save(str(path))


MAKERS = {".pdf": make_pdf, ".pptx": make_pptx, ".docx": make_docx, ".xlsx": make_xlsx}


def write_note(kb_dir: Path, meta: dict) -> Path:
    """Write a minimal but structurally complete note for an extraction record."""
    slug, st = meta["slug"], "." + meta["source_type"]
    unit = UNIT[st]
    if st == ".xlsx":
        anchors = "- 成绩表说明（工作表 成绩，第 2 行）\n- 大纲说明（工作表 大纲，第 2 行）"
    else:
        anchors = NOTE_ANCHOR[st].format(i=meta["units"])
    frontmatter = (
        "---\n"
        f'title: "{meta["title"]}"\n'
        f'source_file: "{meta["source_file"]}"\n'
        f'source_type: "{meta["source_type"]}"\n'
        f"units: {meta['units']}\n"
        f'unit: "{meta["unit"]}"\n'
        f'source_sha256: "{meta["sha256"]}"\n'
        'updated: "2026-01-01"\n'
        "tags: [fixture]\n"
        "---\n\n"
    )
    body = (
        f"# {meta['title']}\n\n## 速览\n\n- **主题**：测试资料\n\n## 主要内容\n\n"
        "- 开头定义与适用条件，结论及其成立条件均在此列明，作为整理后的笔记正文。"
        "这里补充步骤、公式 $O(n\\log n)$、典型例题与关键数据，以及限制与易错点，供检索与复习使用。"
        f"\n{anchors}\n\n## 易错点与考点\n\n- 注意条件（第 1 {unit}）\n\n"
        "## 检索关键词\n\nfixture、test\n\n## 缺口与不确定处\n\n- 末尾内容为图片，未能识别。\n"
    )
    note = kb_dir / "notes" / f"{slug}.md"
    note.parent.mkdir(parents=True, exist_ok=True)
    note.write_text(frontmatter + body, encoding="utf-8")
    return note


class Workspace:
    """Temp workspace with fixtures in two different source directories."""

    def __init__(self, root: Path):
        self.root = root
        self.kb = root / "knowledge_base"
        self.a = root / "课件" / "数学"
        self.b = root / "另一目录"
        self.a.mkdir(parents=True)
        self.b.mkdir(parents=True)
        for ext, maker in MAKERS.items():
            maker(self.a / NAMES[ext])
        # Same file name and different content: a different source, slug conflict.
        make_pdf(self.b / NAMES[".pdf"], pages=4, title="Other PDF")

    def extract(self, *extra: str) -> int:
        return extract.main([str(self.a), str(self.b), "--kb", str(self.kb), *extra])

    def entries(self) -> dict[str, dict]:
        out = {}
        for jf in (self.ws_kb_extract()).glob("*.json"):
            data = json.loads(jf.read_text(encoding="utf-8"))
            src = Path(data["source_file"])
            out[f"{src.parent.name}/{src.name}"] = data
        return out

    def ws_kb_extract(self) -> Path:
        return self.kb / "_extract"


def entries_by_slug(kb_dir: Path) -> dict[str, dict]:
    out = {}
    for jf in (kb_dir / "_extract").glob("*.json"):
        data = json.loads(jf.read_text(encoding="utf-8"))
        out[data["slug"]] = data
    return out


class SilenceMixin:
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.ws = Workspace(Path(self._tmp.name))
        patcher = mock.patch("sys.stdout", new_callable=io.StringIO)
        patcher.start()
        self.addCleanup(patcher.stop)


class ExtractionTest(SilenceMixin, unittest.TestCase):
    def test_all_types_extracted_into_single_workspace_kb(self):
        self.assertEqual(self.ws.extract(), 0)
        entries = self.ws.entries()
        self.assertEqual(len(entries), 5)
        for key, meta in entries.items():
            ext = Path(key).suffix
            expected_units = 4 if key.startswith("另一目录/") else UNITS[ext]
            self.assertEqual((meta["units"], meta["unit"]), (expected_units, UNIT[ext]), key)
            self.assertEqual(meta["schema"], 2)
            md = (self.ws.kb / "_extract" / f"{meta['slug']}.md").read_text(encoding="utf-8")
            self.assertIn(meta["sha256"], md)
            self.assertTrue(md.strip())
        self.assertEqual(sorted(p.name for p in self.ws.kb.iterdir()), ["_extract"])

    def test_pdf_page_anchors_and_full_coverage(self):
        self.ws.extract()
        meta = self.ws.entries()["数学/讲义.pdf"]
        md = (self.ws.kb / "_extract" / f"{meta['slug']}.md").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r"^## 第 (\d+) 页$", md, re.M), ["1", "2", "3"])
        self.assertEqual(meta["visual_review"], [3])
        self.assertEqual(len(meta["visual_images"]), 1)
        self.assertTrue((self.ws.kb / "_extract" / meta["visual_images"][0]).is_file())
        self.assertEqual(meta["title"], "Fixture PDF")

    def test_pptx_slide_anchors(self):
        self.ws.extract()
        meta = self.ws.entries()["数学/课件.pptx"]
        md = (self.ws.kb / "_extract" / f"{meta['slug']}.md").read_text(encoding="utf-8")
        self.assertEqual(
            re.findall(r"^## 第 (\d+) 张 — (.+)$", md, re.M),
            [("1", "Topic 1"), ("2", "Topic 2"), ("3", "Topic 3")],
        )
        self.assertIn("O(n log n)", md)
        self.assertEqual(meta["visual_review"], [])

    def test_docx_block_anchors(self):
        self.ws.extract()
        meta = self.ws.entries()["数学/笔记.docx"]
        md = (self.ws.kb / "_extract" / f"{meta['slug']}.md").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r"^【第 (\d+) 块】$", md, re.M), [str(i) for i in range(1, 11)])
        self.assertIn("## Section 5", md)
        self.assertEqual(meta["title"], "Fixture Notes")

    def test_xlsx_sheets_rows_and_formulas(self):
        self.ws.extract()
        meta = self.ws.entries()["数学/成绩.xlsx"]
        md = (self.ws.kb / "_extract" / f"{meta['slug']}.md").read_text(encoding="utf-8")
        self.assertIn("## 工作表：成绩", md)
        self.assertIn("## 工作表：大纲", md)
        self.assertIn("| 2 | 甲 | 90 | =B2>=60 |", md)
        self.assertEqual(meta["doc_metadata"]["sheetnames"], ["成绩", "大纲"])

    def test_slug_conflict_between_different_sources(self):
        self.ws.extract()
        entries = self.ws.entries()
        self.assertEqual(entries["数学/讲义.pdf"]["slug"], "讲义")
        self.assertEqual(entries["另一目录/讲义.pdf"]["slug"], "讲义-2")
        self.assertNotEqual(entries["数学/讲义.pdf"]["sha256"], entries["另一目录/讲义.pdf"]["sha256"])

    def test_incremental_skip_and_update(self):
        self.assertEqual(self.ws.extract(), 0)
        meta = self.ws.entries()["数学/讲义.pdf"]
        write_note(self.ws.kb, meta)
        md_path = self.ws.kb / "_extract" / "讲义.md"
        note_path = self.ws.kb / "notes" / "讲义.md"
        md_before = md_path.read_bytes()
        note_before = note_path.read_text(encoding="utf-8")

        # Unchanged source + note exists -> skipped, nothing rewritten.
        self.assertEqual(self.ws.extract(), 0)
        self.assertEqual(md_path.read_bytes(), md_before)
        self.assertEqual(note_path.read_text(encoding="utf-8"), note_before)

        # Source changed -> same slug, re-extracted, other entries untouched, note kept.
        other_json = self.ws.kb / "_extract" / "讲义-2.json"
        other_before = other_json.read_bytes()
        make_pdf(self.ws.a / "讲义.pdf", pages=4)
        self.assertEqual(self.ws.extract(), 0)
        new = self.ws.entries()["数学/讲义.pdf"]
        self.assertEqual(new["slug"], meta["slug"])
        self.assertEqual(new["units"], 4)
        self.assertNotEqual(new["sha256"], meta["sha256"])
        self.assertEqual(other_json.read_bytes(), other_before)
        self.assertTrue(note_path.exists())

    def test_force_reextract(self):
        self.ws.extract()
        meta = self.ws.entries()["数学/讲义.pdf"]
        write_note(self.ws.kb, meta)
        self.assertEqual(self.ws.extract("--force"), 0)
        self.assertEqual(self.ws.entries()["数学/讲义.pdf"]["sha256"], meta["sha256"])

    def test_own_output_and_temp_files_are_not_inputs(self):
        self.ws.extract()
        make_pdf(self.ws.kb / "nested.pdf")
        (self.ws.root / ".study-scratch").mkdir()
        make_pdf(self.ws.root / ".study-scratch" / "x.pdf")
        (self.ws.a / "~$lock.pdf").write_bytes(b"nope")
        before = {p.name for p in (self.ws.kb / "_extract").glob("*.json")}
        self.assertEqual(self.ws.extract(), 0)
        self.assertEqual({p.name for p in (self.ws.kb / "_extract").glob("*.json")}, before)

    def test_one_bad_file_does_not_stop_others(self):
        rc = extract.main([str(self.ws.a / "讲义.pdf"), str(self.ws.root / "missing.pdf"), "--kb", str(self.ws.kb)])
        self.assertEqual(rc, 1)
        self.assertEqual(len(list((self.ws.kb / "_extract").glob("*.json"))), 1)

    def test_source_files_are_not_modified(self):
        before = {p: p.read_bytes() for p in self.ws.a.iterdir()}
        self.ws.extract()
        self.assertEqual({p: p.read_bytes() for p in self.ws.a.iterdir()}, before)

    def test_old_schema_is_rejected_without_overwriting_existing_extract(self):
        self.ws.extract()
        metadata = self.ws.kb / "_extract" / "讲义.json"
        data = json.loads(metadata.read_text(encoding="utf-8"))
        data["schema"] = 1
        metadata.write_text(json.dumps(data), encoding="utf-8")
        before = (self.ws.kb / "_extract" / "讲义.md").read_bytes()
        self.assertEqual(self.ws.extract(), 1)
        self.assertEqual((self.ws.kb / "_extract" / "讲义.md").read_bytes(), before)

    def test_course_directory_named_notes_is_not_skipped(self):
        course = self.ws.root / "notes"
        course.mkdir()
        make_pdf(course / "valid-course.pdf")
        self.assertEqual(extract.main([str(course), "--kb", str(self.ws.kb)]), 0)
        self.assertTrue((self.ws.kb / "_extract" / "valid-course.json").is_file())

    def test_xlsx_defaults_cover_beyond_the_legacy_caps(self):
        from openpyxl import Workbook
        from openpyxl.utils import get_column_letter

        source = self.ws.root / "wide.xlsx"
        wb = Workbook()
        ws = wb.active
        for row in range(1, 206):
            for col in range(1, 26):
                ws.cell(row=row, column=col, value=f"r{row}c{col}")
        wb.save(source)
        self.assertEqual(extract.main([str(source), "--kb", str(self.ws.kb)]), 0)
        text = (self.ws.kb / "_extract" / "wide.md").read_text(encoding="utf-8")
        self.assertIn(get_column_letter(25), text)
        self.assertIn("r205c25", text)


class IndexAndVerifyTest(SilenceMixin, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.ws.extract()
        for meta in entries_by_slug(self.ws.kb).values():
            write_note(self.ws.kb, meta)
        self.index = self.ws.kb / "index.md"

    def test_index_generated_from_metadata(self):
        self.assertEqual(kb.main(["index", "--kb", str(self.ws.kb)]), 0)
        text = self.index.read_text(encoding="utf-8")
        for slug in entries_by_slug(self.ws.kb):
            self.assertEqual(text.count(f"](notes/{slug}.md) |"), 1, slug)
        self.assertIn("| [Fixture PDF](notes/讲义.md) | （待填写） | （待填写） | 3 页 |", text)
        self.assertIn("| [Other PDF](notes/讲义-2.md) | （待填写） | （待填写） | 4 页 |", text)
        self.assertIn("## 主题速查", text)

    def test_index_keeps_summary_keywords_and_topic_section(self):
        kb.main(["index", "--kb", str(self.ws.kb)])
        text = self.index.read_text(encoding="utf-8")
        text = text.replace("（待填写） | （待填写） | 3 页", "定理论证 | 定理、证明 | 3 页", 1)
        text = text.replace(
            "## 主题速查\n",
            "## 主题速查\n\n- **定理** — [Fixture PDF](notes/讲义.md)（第 1 节）\n\n随意的说明行。\n",
        )
        self.index.write_text(text, encoding="utf-8")
        self.assertEqual(kb.main(["index", "--kb", str(self.ws.kb)]), 0)
        after = self.index.read_text(encoding="utf-8")
        self.assertIn("| 定理论证 | 定理、证明 | 3 页 |", after)
        self.assertIn("- **定理** — [Fixture PDF](notes/讲义.md)（第 1 节）", after)
        self.assertIn("随意的说明行。", after)

    def test_verify_passes_on_complete_kb(self):
        kb.main(["index", "--kb", str(self.ws.kb)])
        errors, warnings = kb.verify(self.ws.kb)
        self.assertEqual(errors, [])
        self.assertEqual(kb.main(["verify", "--kb", str(self.ws.kb)]), 0)

    def test_verify_detects_incomplete_coverage_and_stale_source(self):
        kb.main(["index", "--kb", str(self.ws.kb)])
        note = self.ws.kb / "notes" / "讲义.md"
        note.write_text(note.read_text(encoding="utf-8").replace("（第 3 页）", "（第 2 页）"), encoding="utf-8")
        make_pdf(self.ws.a / "讲义.pdf", pages=4)
        self.assertEqual(kb.main(["verify", "--kb", str(self.ws.kb)]), 1)
        errors, _ = kb.verify(self.ws.kb)
        self.assertTrue(any("未覆盖到第 3 页" in e for e in errors), errors)
        self.assertTrue(any("来源文件内容已变化" in e for e in errors), errors)

    def test_verify_detects_missing_index_entry_and_bad_links(self):
        self.index.write_text(
            "# 知识库索引\n\n## 文档\n\n"
            + kb.DOCS_HEADER
            + "\n| --- | --- | --- | --- | --- | --- |\n\n## 主题速查\n\n- [x](notes/missing.md)\n",
            encoding="utf-8",
        )
        errors, _ = kb.verify(self.ws.kb)
        self.assertTrue(any("文档表缺少 讲义" in e for e in errors), errors)
        self.assertTrue(any("notes/missing.md" in e for e in errors), errors)

    def test_verify_flags_missing_note_and_copied_extract(self):
        (self.ws.kb / "notes" / "讲义.md").unlink()
        errors, _ = kb.verify(self.ws.kb)
        self.assertTrue(any("讲义：笔记不存在或为空" in e for e in errors), errors)
        extract_text = (self.ws.kb / "_extract" / "讲义.md").read_text(encoding="utf-8")
        (self.ws.kb / "notes" / "讲义.md").write_text("---\ntitle: x\n---\n\n" + extract_text, encoding="utf-8")
        errors, _ = kb.verify(self.ws.kb)
        self.assertTrue(any("疑似直接复制 _extract" in e for e in errors), errors)

    def test_rebuild_only_touches_kb_dirs(self):
        kb.main(["index", "--kb", str(self.ws.kb)])
        self.assertEqual(kb.main(["rebuild", "--kb", str(self.ws.kb)]), 0)
        self.assertEqual(list(self.ws.kb.iterdir()), [])
        self.assertTrue((self.ws.a / "讲义.pdf").exists())
        other = self.ws.root / "课件"
        self.assertEqual(kb.main(["rebuild", "--kb", str(other)]), 2)
        self.assertTrue((other / "数学" / "讲义.pdf").exists())
        self.assertEqual(kb.main(["rebuild", "--kb", str(self.ws.root)]), 2)
        self.assertTrue((self.ws.root / "课件").exists())


class SkillFilesTest(unittest.TestCase):
    def test_assets_exist(self):
        for name in (
            "SKILL.md",
            "assets/kb-README.md",
            "assets/index-template.md",
            "assets/note-template.md",
            "scripts/extract.py",
            "scripts/kb.py",
        ):
            self.assertTrue((SKILL / name).is_file(), name)

    def test_scripts_declare_pep723_and_pymupdf(self):
        head = (SKILL / "scripts" / "extract.py").read_text(encoding="utf-8")[:600]
        self.assertIn("# /// script", head)
        self.assertIn("pymupdf", head)
        self.assertNotIn("pypdf", head)

    def test_skill_text_states_v2_rules(self):
        text = (SKILL / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn("knowledge_base", text)
        self.assertIn("工作区根", text)
        self.assertIn("sha256", text)
        self.assertIn("office", text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
