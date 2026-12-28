from __future__ import annotations

import csv
import html
import io
import json
import re
from typing import Any
from xml.sax.saxutils import escape as xml_escape

from docx import Document
from docx.shared import Inches, Pt, RGBColor
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from pptx import Presentation
from pptx.dml.color import RGBColor as PptxRGB
from pptx.util import Inches as PptxInches
from pptx.util import Pt as PptxPt
from reportlab.lib import colors
from reportlab.lib.pagesizes import LETTER
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import inch
from reportlab.platypus import (
    HRFlowable,
    Paragraph,
    Preformatted,
    SimpleDocTemplate,
    Spacer,
    Table,
    TableStyle,
)

_FILENAME_SAFE_RE = re.compile(r"[^A-Za-z0-9._-]+")


def safe_filename(title: str, ext: str) -> str:
    base = _FILENAME_SAFE_RE.sub("-", (title or "export").strip()).strip("-._") or "export"
    base = base[:80]
    clean_ext = ext.lstrip(".")
    return f"{base}.{clean_ext}"


# ---------------------------------------------------------------------------
# Lightweight Markdown/Table parsing helpers
# ---------------------------------------------------------------------------


def _split_md_row(line: str) -> list[str]:
    stripped = line.strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|"):
        stripped = stripped[:-1]
    return [cell.strip() for cell in stripped.split("|")]


def _is_md_separator_row(line: str) -> bool:
    cells = _split_md_row(line)
    if not cells:
        return False
    return all(bool(re.match(r"^:?-{2,}:?$", c.replace(" ", ""))) for c in cells if c)


def _extract_tables_from_content(content: str) -> list[tuple[str, list[list[Any]]]]:
    """Parse JSON arrays/dicts, CSV, or Markdown tables into named sheets of rows."""
    text = (content or "").strip()
    if not text:
        return [("Sheet1", [["Value"], [""]])]

    # 1. JSON array or object
    if text.startswith("[") or text.startswith("{"):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, list) and parsed:
                if all(isinstance(r, dict) for r in parsed):
                    headers: list[str] = []
                    for r in parsed:
                        for k in r.keys():
                            ks = str(k)
                            if ks not in headers:
                                headers.append(ks)
                    rows: list[list[Any]] = [headers]
                    for r in parsed:
                        rows.append([r.get(h, "") for h in headers])
                    return [("Data", rows)]
                if all(isinstance(r, list) for r in parsed):
                    return [("Data", parsed)]
                return [("Data", [["Value"]] + [[x] for x in parsed])]
            if isinstance(parsed, dict):
                rows = [["Key", "Value"]]
                for k, v in parsed.items():
                    rows.append([str(k), json.dumps(v) if isinstance(v, (dict, list)) else v])
                return [("Data", rows)]
        except json.JSONDecodeError:
            pass

    # 2. Markdown tables (supports multiple tables with preceding heading as sheet title)
    lines = text.splitlines()
    tables: list[tuple[str, list[list[Any]]]] = []
    current_heading = "Sheet"
    i = 0
    while i < len(lines):
        line = lines[i]
        hm = re.match(r"^#{1,3}\s+(.+)$", line.strip())
        if hm:
            current_heading = re.sub(r"[\[\]:*?/\\]", "", hm.group(1).strip())[:28] or "Sheet"
        if "|" in line and i + 1 < len(lines) and "|" in lines[i + 1] and _is_md_separator_row(lines[i + 1]):
            header = _split_md_row(line)
            rows = [header]
            i += 2
            while i < len(lines) and "|" in lines[i] and lines[i].strip().startswith("|"):
                rows.append(_split_md_row(lines[i]))
                i += 1
            sheet_name = current_heading if len(tables) == 0 else f"{current_heading}_{len(tables) + 1}"
            tables.append((sheet_name[:31], rows))
            continue
        i += 1

    if tables:
        return tables

    # 3. Raw CSV detection (consistent comma/tab delimiter across >=2 lines)
    if len(lines) >= 2 and ("," in lines[0] or "\t" in lines[0]):
        delim = "\t" if lines[0].count("\t") > lines[0].count(",") else ","
        reader = csv.reader(io.StringIO(text), delimiter=delim)
        csv_rows = [row for row in reader if any(cell.strip() for cell in row)]
        if csv_rows and len(csv_rows[0]) >= 2:
            return [("Data", csv_rows)]

    # 4. Fallback: plain text rows
    return [("Document", [["Line", "Content"]] + [[idx + 1, ln] for idx, ln in enumerate(lines)])]


def _coerce_excel_value(val: Any) -> Any:
    """Preserve Excel formulas verbatim (starting with '='), coerce numeric strings safely."""
    if isinstance(val, (int, float, bool)) or val is None:
        return val
    s = str(val).strip()
    if not s:
        return ""
    if s.startswith("="):
        return s  # Preserve real Excel formula!
    if re.match(r"^-?\d+$", s):
        try:
            return int(s)
        except ValueError:
            return s
    if re.match(r"^-?\d+\.\d+$", s):
        try:
            return float(s)
        except ValueError:
            return s
    return s


def _inline_md_to_html(text: str) -> str:
    escaped = html.escape(text)
    escaped = re.sub(r"`([^`]+)`", r"<code>\1</code>", escaped)
    escaped = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", escaped)
    escaped = re.sub(r"(?<!\*)\*([^*]+)\*(?!\*)", r"<em>\1</em>", escaped)
    escaped = re.sub(
        r"\[([^\]]+)\]\((https?://[^)\s]+)\)",
        r'<a href="\2" target="_blank" rel="noopener noreferrer">\1</a>',
        escaped,
    )
    return escaped


def _inline_md_to_reportlab(text: str) -> str:
    escaped = xml_escape(text)
    escaped = re.sub(r"`([^`]+)`", r'<font face="Courier" color="#334155">\1</font>', escaped)
    escaped = re.sub(r"\*\*([^*]+)\*\*", r"<b>\1</b>", escaped)
    escaped = re.sub(r"(?<!\*)\*([^*]+)\*(?!\*)", r"<i>\1</i>", escaped)
    return escaped


def _markdown_to_html_body(content: str) -> str:
    lines = (content or "").splitlines()
    out: list[str] = []
    in_code = False
    code_buf: list[str] = []
    code_lang = ""
    in_ul = False
    in_ol = False
    i = 0

    def close_lists() -> None:
        nonlocal in_ul, in_ol
        if in_ul:
            out.append("</ul>")
            in_ul = False
        if in_ol:
            out.append("</ol>")
            in_ol = False

    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        if stripped.startswith("```"):
            close_lists()
            if not in_code:
                in_code = True
                code_lang = stripped[3:].strip()
                code_buf = []
            else:
                lang_cls = f' class="language-{html.escape(code_lang)}"' if code_lang else ""
                out.append(f"<pre><code{lang_cls}>{html.escape(chr(10).join(code_buf))}</code></pre>")
                in_code = False
                code_buf = []
            i += 1
            continue

        if in_code:
            code_buf.append(line)
            i += 1
            continue

        if not stripped:
            close_lists()
            i += 1
            continue

        # Markdown table
        if "|" in line and i + 1 < len(lines) and "|" in lines[i + 1] and _is_md_separator_row(lines[i + 1]):
            close_lists()
            headers = _split_md_row(line)
            out.append("<table><thead><tr>" + "".join(f"<th>{_inline_md_to_html(h)}</th>" for h in headers) + "</tr></thead><tbody>")
            i += 2
            while i < len(lines) and "|" in lines[i] and lines[i].strip().startswith("|"):
                cells = _split_md_row(lines[i])
                out.append("<tr>" + "".join(f"<td>{_inline_md_to_html(c)}</td>" for c in cells) + "</tr>")
                i += 1
            out.append("</tbody></table>")
            continue

        hm = re.match(r"^(#{1,6})\s+(.+)$", stripped)
        if hm:
            close_lists()
            lvl = len(hm.group(1))
            out.append(f"<h{lvl}>{_inline_md_to_html(hm.group(2))}</h{lvl}>")
            i += 1
            continue

        if re.match(r"^([-*_]){3,}$", stripped):
            close_lists()
            out.append("<hr />")
            i += 1
            continue

        if stripped.startswith("> "):
            close_lists()
            out.append(f"<blockquote>{_inline_md_to_html(stripped[2:])}</blockquote>")
            i += 1
            continue

        ul_m = re.match(r"^[-*+]\s+(.+)$", stripped)
        if ul_m:
            if in_ol:
                out.append("</ol>")
                in_ol = False
            if not in_ul:
                out.append("<ul>")
                in_ul = True
            out.append(f"<li>{_inline_md_to_html(ul_m.group(1))}</li>")
            i += 1
            continue

        ol_m = re.match(r"^\d+\.\s+(.+)$", stripped)
        if ol_m:
            if in_ul:
                out.append("</ul>")
                in_ul = False
            if not in_ol:
                out.append("<ol>")
                in_ol = True
            out.append(f"<li>{_inline_md_to_html(ol_m.group(1))}</li>")
            i += 1
            continue

        close_lists()
        out.append(f"<p>{_inline_md_to_html(stripped)}</p>")
        i += 1

    if in_code:
        out.append(f"<pre><code>{html.escape(chr(10).join(code_buf))}</code></pre>")
    close_lists()
    return "\n".join(out)


# ---------------------------------------------------------------------------
# Artifact exporters
# ---------------------------------------------------------------------------

_HTML_CSS = """
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0f172a; background: #ffffff; max-width: 860px; margin: 40px auto; padding: 0 24px; line-height: 1.65; }
h1, h2, h3, h4 { color: #0f172a; margin-top: 1.5em; margin-bottom: 0.5em; line-height: 1.25; }
h1 { font-size: 2rem; border-bottom: 1px solid #e2e8f0; padding-bottom: 0.35em; }
h2 { font-size: 1.45rem; }
pre { background: #0f172a; color: #f8fafc; padding: 14px 16px; border-radius: 8px; overflow-x: auto; font-size: 0.875rem; }
code { background: #f1f5f9; color: #334155; padding: 2px 5px; border-radius: 4px; font-size: 0.9em; }
pre code { background: transparent; color: inherit; padding: 0; }
blockquote { border-left: 4px solid #6366f1; margin: 1em 0; padding: 0.25em 1em; color: #475569; background: #f8fafc; }
table { width: 100%; border-collapse: collapse; margin: 1em 0; font-size: 0.92rem; }
th, td { border: 1px solid #cbd5e1; padding: 8px 12px; text-align: left; }
th { background: #f1f5f9; font-weight: 600; }
hr { border: none; border-top: 1px solid #e2e8f0; margin: 1.5em 0; }
a { color: #4f46e5; }
.meta { color: #64748b; font-size: 0.85rem; margin-bottom: 24px; }
.msg { border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px 18px; margin-bottom: 14px; }
.msg-user { background: #f8fafc; }
.msg-assistant { background: #ffffff; }
.msg-role { font-size: 0.75rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #6366f1; margin-bottom: 6px; }
"""


def export_markdown(title: str, content: str) -> tuple[bytes, str, str]:
    body = content if content.lstrip().startswith("# ") else f"# {title}\n\n{content}"
    return body.encode("utf-8"), "text/markdown; charset=utf-8", "md"


def export_html(title: str, content: str) -> tuple[bytes, str, str]:
    stripped = (content or "").lstrip()
    if stripped.lower().startswith("<!doctype html") or stripped.lower().startswith("<html"):
        return content.encode("utf-8"), "text/html; charset=utf-8", "html"
    body_html = _markdown_to_html_body(content)
    doc = (
        "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">"
        f"<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
        f"<title>{html.escape(title)}</title><style>{_HTML_CSS}</style></head>"
        f"<body><h1>{html.escape(title)}</h1>{body_html}</body></html>"
    )
    return doc.encode("utf-8"), "text/html; charset=utf-8", "html"


def export_csv(title: str, content: str) -> tuple[bytes, str, str]:
    del title
    tables = _extract_tables_from_content(content)
    _, rows = tables[0]
    buf = io.StringIO()
    writer = csv.writer(buf)
    for row in rows:
        writer.writerow(["" if c is None else c for c in row])
    return buf.getvalue().encode("utf-8-sig"), "text/csv; charset=utf-8", "csv"


def export_pdf(title: str, content: str) -> tuple[bytes, str, str]:
    buf = io.BytesIO()
    doc = SimpleDocTemplate(
        buf,
        pagesize=LETTER,
        leftMargin=0.75 * inch,
        rightMargin=0.75 * inch,
        topMargin=0.75 * inch,
        bottomMargin=0.75 * inch,
        title=title,
    )
    styles = getSampleStyleSheet()
    s_title = ParagraphStyle("OmniTitle", parent=styles["Title"], fontSize=20, spaceAfter=12, textColor=colors.HexColor("#0f172a"))
    s_h1 = ParagraphStyle("OmniH1", parent=styles["Heading1"], fontSize=15, spaceBefore=14, spaceAfter=6, textColor=colors.HexColor("#0f172a"))
    s_h2 = ParagraphStyle("OmniH2", parent=styles["Heading2"], fontSize=13, spaceBefore=12, spaceAfter=5, textColor=colors.HexColor("#1e293b"))
    s_h3 = ParagraphStyle("OmniH3", parent=styles["Heading3"], fontSize=11, spaceBefore=10, spaceAfter=4, textColor=colors.HexColor("#334155"))
    s_body = ParagraphStyle("OmniBody", parent=styles["BodyText"], fontSize=10, leading=14.5, spaceAfter=6, textColor=colors.HexColor("#1e293b"))
    s_bullet = ParagraphStyle("OmniBullet", parent=s_body, leftIndent=18, bulletIndent=6, spaceAfter=4)
    s_quote = ParagraphStyle("OmniQuote", parent=s_body, leftIndent=16, textColor=colors.HexColor("#475569"), borderColor=colors.HexColor("#6366f1"))
    s_code = ParagraphStyle(
        "OmniCode",
        fontName="Courier",
        fontSize=8.5,
        leading=11.5,
        backColor=colors.HexColor("#f1f5f9"),
        textColor=colors.HexColor("#0f172a"),
        leftIndent=8,
        rightIndent=8,
        spaceBefore=6,
        spaceAfter=8,
    )

    story: list[Any] = [Paragraph(xml_escape(title), s_title), HRFlowable(width="100%", thickness=1, color=colors.HexColor("#cbd5e1")), Spacer(1, 10)]

    lines = (content or "").splitlines()
    in_code = False
    code_buf: list[str] = []
    i = 0

    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        if stripped.startswith("```"):
            if not in_code:
                in_code = True
                code_buf = []
            else:
                story.append(Preformatted("\n".join(code_buf) or " ", s_code))
                in_code = False
                code_buf = []
            i += 1
            continue
        if in_code:
            code_buf.append(line)
            i += 1
            continue
        if not stripped:
            story.append(Spacer(1, 4))
            i += 1
            continue

        if "|" in line and i + 1 < len(lines) and "|" in lines[i + 1] and _is_md_separator_row(lines[i + 1]):
            rows = [[Paragraph(_inline_md_to_reportlab(c), s_body) for c in _split_md_row(line)]]
            i += 2
            while i < len(lines) and "|" in lines[i] and lines[i].strip().startswith("|"):
                rows.append([Paragraph(_inline_md_to_reportlab(c), s_body) for c in _split_md_row(lines[i])])
                i += 1
            col_count = max(len(r) for r in rows)
            for r in rows:
                while len(r) < col_count:
                    r.append(Paragraph("", s_body))
            tbl = Table(rows, repeatRows=1)
            tbl.setStyle(
                TableStyle(
                    [
                        ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#e2e8f0")),
                        ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#cbd5e1")),
                        ("VALIGN", (0, 0), (-1, -1), "TOP"),
                        ("TOPPADDING", (0, 0), (-1, -1), 5),
                        ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
                        ("LEFTPADDING", (0, 0), (-1, -1), 6),
                        ("RIGHTPADDING", (0, 0), (-1, -1), 6),
                    ]
                )
            )
            story.append(tbl)
            story.append(Spacer(1, 8))
            continue

        hm = re.match(r"^(#{1,6})\s+(.+)$", stripped)
        if hm:
            lvl = len(hm.group(1))
            style = s_h1 if lvl == 1 else (s_h2 if lvl == 2 else s_h3)
            story.append(Paragraph(_inline_md_to_reportlab(hm.group(2)), style))
            i += 1
            continue

        if re.match(r"^([-*_]){3,}$", stripped):
            story.append(Spacer(1, 4))
            story.append(HRFlowable(width="100%", thickness=0.75, color=colors.HexColor("#cbd5e1")))
            story.append(Spacer(1, 6))
            i += 1
            continue

        if stripped.startswith("> "):
            story.append(Paragraph(_inline_md_to_reportlab(stripped[2:]), s_quote))
            i += 1
            continue

        ul_m = re.match(r"^[-*+]\s+(.+)$", stripped)
        if ul_m:
            story.append(Paragraph(_inline_md_to_reportlab(ul_m.group(1)), s_bullet, bulletText="\u2022"))
            i += 1
            continue

        ol_m = re.match(r"^(\d+\.)\s+(.+)$", stripped)
        if ol_m:
            story.append(Paragraph(_inline_md_to_reportlab(ol_m.group(2)), s_bullet, bulletText=ol_m.group(1)))
            i += 1
            continue

        story.append(Paragraph(_inline_md_to_reportlab(stripped), s_body))
        i += 1

    if in_code and code_buf:
        story.append(Preformatted("\n".join(code_buf), s_code))

    def _draw_footer(canvas: Any, doc_obj: Any) -> None:
        canvas.saveState()
        canvas.setFont("Helvetica", 8)
        canvas.setFillColor(colors.HexColor("#94a3b8"))
        canvas.drawRightString(doc_obj.pagesize[0] - 0.75 * inch, 0.45 * inch, f"Page {canvas.getPageNumber()}")
        canvas.restoreState()

    doc.build(story, onFirstPage=_draw_footer, onLaterPages=_draw_footer)
    return buf.getvalue(), "application/pdf", "pdf"


def _add_inline_docx_runs(paragraph: Any, text: str) -> None:
    pattern = re.compile(r"(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)")
    pos = 0
    for match in pattern.finditer(text):
        if match.start() > pos:
            paragraph.add_run(text[pos : match.start()])
        token = match.group(0)
        if token.startswith("**") and token.endswith("**"):
            run = paragraph.add_run(token[2:-2])
            run.bold = True
        elif token.startswith("*") and token.endswith("*"):
            run = paragraph.add_run(token[1:-1])
            run.italic = True
        elif token.startswith("`") and token.endswith("`"):
            run = paragraph.add_run(token[1:-1])
            run.font.name = "Consolas"
            run.font.size = Pt(9.5)
            run.font.color.rgb = RGBColor(0x33, 0x41, 0x55)
        pos = match.end()
    if pos < len(text):
        paragraph.add_run(text[pos:])


def export_docx(title: str, content: str) -> tuple[bytes, str, str]:
    doc = Document()
    doc.add_heading(title, level=0)

    lines = (content or "").splitlines()
    in_code = False
    code_buf: list[str] = []
    i = 0

    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        if stripped.startswith("```"):
            if not in_code:
                in_code = True
                code_buf = []
            else:
                p = doc.add_paragraph()
                p.paragraph_format.left_indent = Inches(0.25)
                run = p.add_run("\n".join(code_buf))
                run.font.name = "Consolas"
                run.font.size = Pt(9)
                run.font.color.rgb = RGBColor(0x1E, 0x29, 0x3B)
                in_code = False
                code_buf = []
            i += 1
            continue
        if in_code:
            code_buf.append(line)
            i += 1
            continue
        if not stripped:
            i += 1
            continue

        if "|" in line and i + 1 < len(lines) and "|" in lines[i + 1] and _is_md_separator_row(lines[i + 1]):
            raw_rows = [_split_md_row(line)]
            i += 2
            while i < len(lines) and "|" in lines[i] and lines[i].strip().startswith("|"):
                raw_rows.append(_split_md_row(lines[i]))
                i += 1
            cols = max(len(r) for r in raw_rows)
            table = doc.add_table(rows=len(raw_rows), cols=cols)
            table.style = "Light Grid Accent 1"
            for r_idx, row in enumerate(raw_rows):
                for c_idx in range(cols):
                    val = row[c_idx] if c_idx < len(row) else ""
                    cell = table.cell(r_idx, c_idx)
                    cell.text = ""
                    _add_inline_docx_runs(cell.paragraphs[0], val)
                    if r_idx == 0:
                        for run in cell.paragraphs[0].runs:
                            run.bold = True
            doc.add_paragraph("")
            continue

        hm = re.match(r"^(#{1,4})\s+(.+)$", stripped)
        if hm:
            doc.add_heading(hm.group(2), level=min(4, len(hm.group(1))))
            i += 1
            continue

        ul_m = re.match(r"^[-*+]\s+(.+)$", stripped)
        if ul_m:
            p = doc.add_paragraph(style="List Bullet")
            _add_inline_docx_runs(p, ul_m.group(1))
            i += 1
            continue

        ol_m = re.match(r"^\d+\.\s+(.+)$", stripped)
        if ol_m:
            p = doc.add_paragraph(style="List Number")
            _add_inline_docx_runs(p, ol_m.group(1))
            i += 1
            continue

        if stripped.startswith("> "):
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Inches(0.35)
            run = p.add_run(stripped[2:])
            run.italic = True
            run.font.color.rgb = RGBColor(0x47, 0x55, 0x69)
            i += 1
            continue

        p = doc.add_paragraph()
        _add_inline_docx_runs(p, stripped)
        i += 1

    if in_code and code_buf:
        p = doc.add_paragraph()
        run = p.add_run("\n".join(code_buf))
        run.font.name = "Consolas"
        run.font.size = Pt(9)

    buf = io.BytesIO()
    doc.save(buf)
    return (
        buf.getvalue(),
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "docx",
    )


def export_xlsx(title: str, content: str) -> tuple[bytes, str, str]:
    wb = Workbook()
    tables = _extract_tables_from_content(content)
    header_fill = PatternFill(start_color="E2E8F0", end_color="E2E8F0", fill_type="solid")
    header_font = Font(bold=True, color="0F172A")

    for idx, (sheet_name, rows) in enumerate(tables):
        ws = wb.active if idx == 0 else wb.create_sheet()
        safe_sheet = re.sub(r"[\[\]:*?/\\]", "", sheet_name or (title[:28] or "Sheet1"))[:31]
        ws.title = safe_sheet or f"Sheet{idx + 1}"

        max_cols = max((len(r) for r in rows), default=1)
        col_widths = [10] * max_cols

        for r_idx, row in enumerate(rows, start=1):
            for c_idx in range(1, max_cols + 1):
                raw_val = row[c_idx - 1] if c_idx - 1 < len(row) else ""
                val = _coerce_excel_value(raw_val)
                cell = ws.cell(row=r_idx, column=c_idx, value=val)
                cell.alignment = Alignment(vertical="top", wrap_text=True)
                if r_idx == 1:
                    cell.font = header_font
                    cell.fill = header_fill
                width_guess = len(str(val)) + 3
                if width_guess > col_widths[c_idx - 1]:
                    col_widths[c_idx - 1] = min(60, width_guess)

        ws.freeze_panes = "A2"
        for c_idx, width in enumerate(col_widths, start=1):
            ws.column_dimensions[get_column_letter(c_idx)].width = max(12, width)

    buf = io.BytesIO()
    wb.save(buf)
    return (
        buf.getvalue(),
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "xlsx",
    )


def _split_slides(title: str, content: str) -> list[tuple[str, list[str]]]:
    text = (content or "").strip()
    if not text:
        return [(title, [])]

    # Explicit slide separators (---)
    if re.search(r"(?m)^---\s*$", text):
        raw_slides = [s.strip() for s in re.split(r"(?m)^---\s*$", text) if s.strip()]
        slides: list[tuple[str, list[str]]] = []
        for idx, block in enumerate(raw_slides, start=1):
            lines = [ln.strip() for ln in block.splitlines() if ln.strip()]
            first = lines[0]
            hm = re.match(r"^#{1,3}\s+(.+)$", first)
            if hm:
                s_title = hm.group(1).strip()
                body = lines[1:]
            else:
                s_title = f"Slide {idx}" if len(first) > 65 else first
                body = lines[1:] if s_title == first else lines
            slides.append((s_title, body))
        return slides

    # Split by H1/H2 headings
    slides = []
    cur_title = ""
    cur_body: list[str] = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        hm = re.match(r"^#{1,2}\s+(.+)$", line)
        if hm:
            if cur_title or cur_body:
                slides.append((cur_title or title, cur_body))
            cur_title = hm.group(1).strip()
            cur_body = []
        else:
            cur_body.append(line)
    if cur_title or cur_body:
        slides.append((cur_title or title, cur_body))

    return slides or [(title, [])]


def export_pptx(title: str, content: str) -> tuple[bytes, str, str]:
    prs = Presentation()
    prs.slide_width = PptxInches(13.333)
    prs.slide_height = PptxInches(7.5)

    # Title slide
    title_slide = prs.slides.add_slide(prs.slide_layouts[0])
    title_slide.shapes.title.text = title
    title_slide.shapes.title.text_frame.paragraphs[0].font.size = PptxPt(40)
    title_slide.shapes.title.text_frame.paragraphs[0].font.color.rgb = PptxRGB(0x0F, 0x17, 0x2A)
    if len(title_slide.placeholders) > 1:
        title_slide.placeholders[1].text = "Generated by OmniStudio AI"

    slides = _split_slides(title, content)
    for s_title, body_lines in slides:
        # Chunk long bullet lists across multiple slides cleanly (max 10 lines/slide).
        chunks = [body_lines[i : i + 10] for i in range(0, len(body_lines), 10)] or [[]]
        for part_idx, chunk in enumerate(chunks):
            slide = prs.slides.add_slide(prs.slide_layouts[1])
            slide.shapes.title.text = s_title if part_idx == 0 else f"{s_title} (cont.)"
            tf = slide.placeholders[1].text_frame
            tf.clear()
            for li, raw_line in enumerate(chunk):
                clean = re.sub(r"^[-*+]\s+", "", raw_line)
                clean = re.sub(r"^\d+\.\s+", "", clean)
                clean = re.sub(r"^#{3,6}\s+", "", clean)
                clean = clean.replace("**", "").replace("`", "")
                p = tf.paragraphs[0] if li == 0 else tf.add_paragraph()
                p.text = clean
                p.level = 0
                p.font.size = PptxPt(18)
                p.font.color.rgb = PptxRGB(0x1E, 0x29, 0x3B)

    buf = io.BytesIO()
    prs.save(buf)
    return (
        buf.getvalue(),
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "pptx",
    )


def export_artifact(title: str, content: str, fmt: str, language: str = "markdown") -> tuple[bytes, str, str]:
    del language
    normalized = (fmt or "md").strip().lower()
    if normalized == "pdf":
        return export_pdf(title, content)
    if normalized == "docx":
        return export_docx(title, content)
    if normalized == "xlsx":
        return export_xlsx(title, content)
    if normalized == "pptx":
        return export_pptx(title, content)
    if normalized == "csv":
        return export_csv(title, content)
    if normalized == "html":
        return export_html(title, content)
    return export_markdown(title, content)


# ---------------------------------------------------------------------------
# Conversation exporters
# ---------------------------------------------------------------------------


def _serialize_conversation_bundle(conversation: dict[str, Any], messages: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "conversation": conversation,
        "messages": messages,
    }


def export_conversation_json(conversation: dict[str, Any], messages: list[dict[str, Any]]) -> bytes:
    return json.dumps(_serialize_conversation_bundle(conversation, messages), indent=2, default=str, ensure_ascii=False).encode("utf-8")


def export_conversation_markdown(conversation: dict[str, Any], messages: list[dict[str, Any]]) -> bytes:
    lines = [
        f"# {conversation.get('title', 'Conversation')}",
        "",
        f"- Model: `{conversation.get('model_id', '')}`",
        f"- Updated: `{conversation.get('updated_at', '')}`",
        "",
        "---",
        "",
    ]
    for m in messages:
        role = str(m.get("role", "user")).capitalize()
        lines.append(f"### {role}")
        if m.get("thought_process"):
            lines.append("<details><summary>Reasoning</summary>")
            lines.append("")
            lines.append(str(m["thought_process"]))
            lines.append("")
            lines.append("</details>")
            lines.append("")
        lines.append(str(m.get("content", "")))
        lines.append("")
    return "\n".join(lines).encode("utf-8")


def export_conversation_html(conversation: dict[str, Any], messages: list[dict[str, Any]]) -> bytes:
    title = str(conversation.get("title") or "Conversation")
    blocks: list[str] = [
        f"<h1>{html.escape(title)}</h1>",
        f"<div class=\"meta\">Model: {html.escape(str(conversation.get('model_id', '')))} &middot; Updated: {html.escape(str(conversation.get('updated_at', '')))}</div>",
    ]
    for m in messages:
        role = str(m.get("role") or "user").lower()
        cls = "msg msg-user" if role == "user" else "msg msg-assistant"
        blocks.append(f'<div class="{cls}"><div class="msg-role">{html.escape(role)}</div>')
        blocks.append(_markdown_to_html_body(str(m.get("content") or "")))
        blocks.append("</div>")
    doc = (
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">"
        f"<title>{html.escape(title)}</title><style>{_HTML_CSS}</style></head>"
        f"<body>{''.join(blocks)}</body></html>"
    )
    return doc.encode("utf-8")


def export_all_conversations_json(bundles: list[dict[str, Any]]) -> bytes:
    return json.dumps({"count": len(bundles), "conversations": bundles}, indent=2, default=str, ensure_ascii=False).encode("utf-8")


def export_all_conversations_html(bundles: list[dict[str, Any]]) -> bytes:
    sections: list[str] = [f"<h1>OmniStudio AI Export ({len(bundles)} conversations)</h1>"]
    for b in bundles:
        conv = b.get("conversation") or {}
        msgs = b.get("messages") or []
        sections.append(f"<hr /><h2>{html.escape(str(conv.get('title') or 'Conversation'))}</h2>")
        sections.append(f"<div class=\"meta\">Model: {html.escape(str(conv.get('model_id', '')))}</div>")
        for m in msgs:
            role = str(m.get("role") or "user").lower()
            cls = "msg msg-user" if role == "user" else "msg msg-assistant"
            sections.append(f'<div class="{cls}"><div class="msg-role">{html.escape(role)}</div>')
            sections.append(_markdown_to_html_body(str(m.get("content") or "")))
            sections.append("</div>")
    doc = (
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">"
        f"<title>OmniStudio AI Conversations</title><style>{_HTML_CSS}</style></head>"
        f"<body>{''.join(sections)}</body></html>"
    )
    return doc.encode("utf-8")
