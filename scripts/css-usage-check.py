"""Detect CSS classes defined in the three custom stylesheets that are never
referenced anywhere in src/, api/, index.html, or public/.

Usage: python3 scripts/css-usage-check.py  (report-only, no modifications)
"""
import re
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
CSS_FILES = [
    ROOT / "src/index.css",
    ROOT / "src/elite-animations.css",
    ROOT / "src/engineering-mode.css",
]
SCAN_GLOBS = ["src/**/*.ts", "src/**/*.tsx", "src/**/*.js", "api/**/*.ts",
              "index.html", "public/**/*.html", "public/*.js", "public/*.webmanifest"]

files = []
for pattern in SCAN_GLOBS:
    for p in ROOT.glob(pattern):
        if p.is_file():
            files.append(p)

non_css_text = "\n".join(f.read_text(encoding="utf-8", errors="ignore") for f in files)

class_def_re = re.compile(r"\.([A-Za-z][A-Za-z0-9_-]+)")

for css in CSS_FILES:
    src = re.sub(r"/\*.*?\*/", "", css.read_text(encoding="utf-8"), flags=re.S)
    defined = sorted(set(class_def_re.findall(src)))
    dead = [c for c in defined if c not in non_css_text]
    print(f"\n== {css.name}: {len(defined)} classes defined, {len(dead)} with ZERO references ==")
    for c in dead:
        print("   ." + c)
