"""Generates real .docx/.xlsx/.pptx/.html/.js test fixtures for
_verify_doc_viewers.js, into scripts/_fixtures/ (regenerated on each run,
not committed). Requires python-docx, openpyxl, python-pptx -- already
available in this environment; install with
`pip install python-docx openpyxl python-pptx` if missing elsewhere.
"""
import os
from docx import Document
from openpyxl import Workbook
from pptx import Presentation

OUT_DIR = os.path.join(os.path.dirname(__file__), "_fixtures")


def main():
    os.makedirs(OUT_DIR, exist_ok=True)

    doc = Document()
    doc.add_heading("Catalase Doc Viewer Test", level=1)
    doc.add_paragraph("This is a plain paragraph to confirm rendering works.")
    doc.add_paragraph("Bullet one", style="List Bullet")
    doc.add_paragraph("Bullet two", style="List Bullet")
    doc.save(os.path.join(OUT_DIR, "sample.docx"))

    wb = Workbook()
    ws1 = wb.active
    ws1.title = "Sheet1"
    ws1.append(["Name", "Score"])
    ws1.append(["Alice", 95])
    ws1.append(["Bob", 88])
    ws2 = wb.create_sheet("Sheet2")
    ws2.append(["X", "Y"])
    ws2.append([1, 2])
    wb.save(os.path.join(OUT_DIR, "sample.xlsx"))

    prs = Presentation()
    slide_layout = prs.slide_layouts[1]
    slide1 = prs.slides.add_slide(slide_layout)
    slide1.shapes.title.text = "Catalase Slide Outline Test"
    slide1.placeholders[1].text = "First bullet\nSecond bullet"
    slide2 = prs.slides.add_slide(slide_layout)
    slide2.shapes.title.text = "Second Slide"
    slide2.placeholders[1].text = "More content here"
    prs.save(os.path.join(OUT_DIR, "sample.pptx"))

    with open(os.path.join(OUT_DIR, "corrupt.docx"), "wb") as f:
        f.write(b"not a real docx file, just garbage bytes")

    with open(os.path.join(OUT_DIR, "sample.html"), "w", encoding="utf-8") as f:
        f.write(
            "<html><body><h1 id='marker'>Catalase HTML Preview Test</h1>"
            "<p>If you can read this rendered, the Browser routing works.</p></body></html>"
        )

    with open(os.path.join(OUT_DIR, "plain.js"), "w", encoding="utf-8") as f:
        f.write("console.log('plain text file');\n")

    print("fixtures written to", OUT_DIR)


if __name__ == "__main__":
    main()
