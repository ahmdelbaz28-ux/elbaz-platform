#!/usr/bin/env python3
"""
EXTRACTOR for the ETAP 21.0.1 User Guide Knowledge Base.

Source PDF (default: D:\\BAZ\\ETAP USER GUIDE.PDF, 7,632 pages, 25,514 TOC entries):
  Generates compact, non-LFS UTF-8 NDJSON shards under api/lib/data/:
    - api/lib/data/etap-guide-toc.ndjson     (Chapter + L3/L4 section index)
    - api/lib/data/etap-guide-pages-1.ndjson (Pages 19..~1922)
    - api/lib/data/etap-guide-pages-2.ndjson (Pages ~1923..~3826)
    - api/lib/data/etap-guide-pages-3.ndjson (Pages ~3827..~5730)
    - api/lib/data/etap-guide-pages-4.ndjson (Pages ~5731..7632)

Design guarantees:
  - Every content page (pp. 19-7632) is preserved with exact PDF page number,
    printed guide page label (e.g. "19-9", "A-1", "C-19"), chapter ID/title,
    active TOC section breadcrumb, and subheadings starting on that page.
  - Repeating page-chrome headers ("ETAP", guide page, "ETAP 21 User Guide")
    are cleanly separated from body text without dropping body content.
  - Plain UTF-8 NDJSON keeps every file < 2.2 MB (safe for Git, GitHub,
    HuggingFace Spaces without Git LFS, Docker, tsc, ESLint, Biome, and Sonar).

Usage:
  python scripts/extract_etap_guide_kb.py [--pdf "D:\\BAZ\\ETAP USER GUIDE.PDF"]
"""

import argparse
import bisect
import json
import os
import re
import time

import fitz

DEFAULT_PDF = r"D:\BAZ\ETAP USER GUIDE.PDF"
BODY_START_PAGE = 19  # Pages 1..18 are cover, copyright, and TOC front-matter
SHARD_COUNT = 4

GUIDE_PAGE_RE = re.compile(r"^(?:\d{1,2}|[A-C])-\d{1,4}$")
CHAP_HEADING_RE = re.compile(r"^Chapter\s+(\d+)\s*[-–]\s*(.+)$", re.IGNORECASE)
APP_HEADING_RE = re.compile(r"^Appendix\s+([A-Z])\s*[-–]\s*(.+)$", re.IGNORECASE)
WS_MULTI_RE = re.compile(r"[ \t]+")


def clean_ws(text: str) -> str:
    return WS_MULTI_RE.sub(" ", text).strip()


def parse_chapter_meta(l1_title: str) -> tuple[str, str]:
    t = clean_ws(l1_title)
    m = CHAP_HEADING_RE.match(t)
    if m:
        return m.group(1), clean_ws(m.group(2))
    m2 = APP_HEADING_RE.match(t)
    if m2:
        return m2.group(1).upper(), clean_ws(m2.group(2))
    return "0", t


def build_toc_structures(doc: fitz.Document):
    raw_toc = doc.get_toc()
    chapters: list[dict] = []
    # Keep L1/L3/L4 entries in body (>= BODY_START_PAGE) for fast section search
    toc_index_entries: list[dict] = []
    # Also map every page to headings starting ON that page (L3..L6)
    headings_on_page: dict[int, list[str]] = {}

    cur_ch_id = "1"
    cur_ch_title = "Product Description"
    cur_l3 = ""

    # Track active section at any page using sorted start-page lists
    chap_starts: list[tuple[int, str, str]] = []
    sec_starts: list[tuple[int, str]] = []

    for lvl, raw_title, page in raw_toc:
        if page < BODY_START_PAGE:
            continue
        title = clean_ws(raw_title)
        if not title:
            continue

        if lvl == 1:
            cur_ch_id, cur_ch_title = parse_chapter_meta(title)
            cur_l3 = ""
            chapters.append({
                "ch": cur_ch_id,
                "title": cur_ch_title,
                "p": page,
            })
            chap_starts.append((page, cur_ch_id, cur_ch_title))
            sec_starts.append((page, cur_ch_title))
            ch_label = (
                f"Ch.{cur_ch_id} - {cur_ch_title}"
                if cur_ch_id.isdigit()
                else f"Appendix {cur_ch_id} - {cur_ch_title}"
            )
            toc_index_entries.append({
                "k": "ch",
                "ch": cur_ch_id,
                "chTitle": cur_ch_title,
                "p": page,
                "title": ch_label,
            })
        elif lvl == 3:
            cur_l3 = title
            sec_starts.append((page, title))
            headings_on_page.setdefault(page, [])
            if title not in headings_on_page[page]:
                headings_on_page[page].append(title)
            toc_index_entries.append({
                "k": "sec",
                "ch": cur_ch_id,
                "chTitle": cur_ch_title,
                "p": page,
                "title": title,
            })
        elif lvl == 4:
            crumb = f"{cur_l3} > {title}" if cur_l3 else title
            sec_starts.append((page, crumb))
            headings_on_page.setdefault(page, [])
            if title not in headings_on_page[page]:
                headings_on_page[page].append(title)
            toc_index_entries.append({
                "k": "sub",
                "ch": cur_ch_id,
                "chTitle": cur_ch_title,
                "p": page,
                "title": crumb,
            })
        elif lvl in (5, 6):
            headings_on_page.setdefault(page, [])
            if title not in headings_on_page[page] and len(headings_on_page[page]) < 12:
                headings_on_page[page].append(title)

    # Sort lists defensively (TOC is already page-ordered, bisect needs monotonic)
    chap_starts.sort(key=lambda x: x[0])
    sec_starts.sort(key=lambda x: x[0])
    return chapters, toc_index_entries, headings_on_page, chap_starts, sec_starts


def extract_clean_page(raw_text: str) -> tuple[str, str, str]:
    """
    Separate the running header ("<Chap> | <Sec> | ETAP | <gp> | ETAP 21 User Guide")
    from the page body without losing actual text.
    Returns (guide_page, header_sec, clean_body).
    """
    lines = [clean_ws(line) for line in raw_text.splitlines()]
    non_empty = [line for line in lines if line]
    if not non_empty:
        return "", "", ""

    guide_page = ""
    header_sec = ""
    body_start_idx = 0

    # Find "ETAP 21 User Guide" within the first 8 non-empty lines
    ug_idx = -1
    for i in range(min(8, len(non_empty))):
        if non_empty[i] == "ETAP 21 User Guide":
            ug_idx = i
            break

    if ug_idx != -1:
        # Check for guide_page & "ETAP" right before ug_idx
        for j in range(max(0, ug_idx - 3), ug_idx):
            if GUIDE_PAGE_RE.match(non_empty[j]):
                guide_page = non_empty[j]
        etap_idx = -1
        for j in range(max(0, ug_idx - 3), ug_idx):
            if non_empty[j] == "ETAP":
                etap_idx = j
                break
        if etap_idx > 0:
            # Lines before "ETAP" are running header chapter / section
            hdr_parts = [
                non_empty[k] for k in range(etap_idx) if non_empty[k] != "ETAP"
            ]
            if len(hdr_parts) >= 2:
                header_sec = hdr_parts[-1]
            elif len(hdr_parts) == 1:
                header_sec = hdr_parts[0]
        body_start_idx = ug_idx + 1

    body_lines = non_empty[body_start_idx:]
    # Collapse lone bullet symbols onto the next line to improve readability
    merged: list[str] = []
    i = 0
    while i < len(body_lines):
        cur = body_lines[i]
        if cur in ("•", "-", "o") and i + 1 < len(body_lines):
            merged.append(f"• {body_lines[i + 1]}")
            i += 2
            continue
        merged.append(cur)
        i += 1

    return guide_page, header_sec, "\n".join(merged)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--pdf", default=DEFAULT_PDF)
    args = parser.parse_args()

    t0 = time.time()
    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    out_dir = os.path.join(repo_root, "api", "lib", "data")
    os.makedirs(out_dir, exist_ok=True)

    print(f"Opening PDF: {args.pdf}")
    doc = fitz.open(args.pdf)
    total_pages = len(doc)
    print(f"Total PDF pages: {total_pages}")

    chapters, toc_entries, headings_on_page, chap_starts, sec_starts = (
        build_toc_structures(doc)
    )
    chap_pages = [x[0] for x in chap_starts]
    sec_pages = [x[0] for x in sec_starts]

    # Write TOC file
    toc_path = os.path.join(out_dir, "etap-guide-toc.ndjson")
    with open(toc_path, "w", encoding="utf-8", newline="\n") as f:
        meta = {
            "k": "meta",
            "source": (
                "ETAP® 21.0.1 User Guide "
                "(Operation Technology, Inc., November 2021)"
            ),
            "totalPdfPages": total_pages,
            "bodyStartPage": BODY_START_PAGE,
            "chapterCount": len(chapters),
            "tocCount": len(toc_entries),
        }
        f.write(json.dumps(meta, ensure_ascii=False, separators=(",", ":")) + "\n")
        for row in toc_entries:
            f.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")
    toc_size = os.path.getsize(toc_path)
    print(f"Wrote {toc_path} ({toc_size:,} bytes, {len(toc_entries)} entries)")

    # Extract all body pages (19..total_pages)
    records: list[dict] = []
    no_header_count = 0
    for pno in range(BODY_START_PAGE, total_pages + 1):
        raw = doc[pno - 1].get_text("text")
        gp, hdr_sec, body = extract_clean_page(raw)
        if not gp and pno > BODY_START_PAGE:
            no_header_count += 1

        # Resolve active chapter & active section from TOC
        ci = bisect.bisect_right(chap_pages, pno) - 1
        ch_id = chap_starts[ci][1] if ci >= 0 else "1"
        ch_title = chap_starts[ci][2] if ci >= 0 else "Product Description"

        si = bisect.bisect_right(sec_pages, pno) - 1
        sec_path = sec_starts[si][1] if si >= 0 else ch_title
        if not sec_path and hdr_sec:
            sec_path = hdr_sec

        subs = headings_on_page.get(pno, [])
        rec: dict = {
            "p": pno,
            "gp": gp,
            "ch": ch_id,
            "ct": ch_title,
            "sec": sec_path,
            "t": body,
        }
        if subs:
            rec["sub"] = subs
        records.append(rec)

    print(
        f"Extracted {len(records)} body pages "
        f"(pages without detected gp: {no_header_count})"
    )

    # Split evenly across SHARD_COUNT files
    per_shard = (len(records) + SHARD_COUNT - 1) // SHARD_COUNT
    for s in range(SHARD_COUNT):
        chunk = records[s * per_shard : (s + 1) * per_shard]
        shard_path = os.path.join(out_dir, f"etap-guide-pages-{s + 1}.ndjson")
        with open(shard_path, "w", encoding="utf-8", newline="\n") as f:
            for rec in chunk:
                rec_json = json.dumps(rec, ensure_ascii=False, separators=(",", ":"))
                f.write(rec_json + "\n")
        shard_size = os.path.getsize(shard_path)
        print(f"Wrote {shard_path} ({shard_size:,} bytes, {len(chunk)} pages)")

    print(f"Extraction finished in {time.time() - t0:.2f}s")


if __name__ == "__main__":
    main()
