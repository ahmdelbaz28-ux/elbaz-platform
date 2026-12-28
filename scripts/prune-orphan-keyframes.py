#!/usr/bin/env python3
"""Second-pass orphan @keyframes removal (robust, loop-until-stable).
A @keyframes block is removed when its name is referenced nowhere OUTSIDE
@keyframes headers in: both css files (minus this block) + all ts/ts/html.
"""
import re
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
CSS_FILES = [ROOT / "src/index.css", ROOT / "src/elite-animations.css"]
sources = []
for pat in ["src/**/*.ts", "src/**/*.tsx", "api/**/*.ts", "index.html"]:
    sources += [p.read_text(encoding="utf-8", errors="ignore") for p in ROOT.glob(pat) if p.is_file()]
SRC_TEXT = "\n".join(sources)


def block_end(text: str, brace: int) -> int:
    depth = 0
    i = brace
    while i < len(text):
        if text[i] == "{":
            depth += 1
        elif text[i] == "}":
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    return len(text)


total_removed = []
changed = True
while changed:
    changed = False
    for css in CSS_FILES:
        text = css.read_text(encoding="utf-8")
        for m in re.finditer(r"@keyframes\s+([\w-]+)\s*\{", text):
            name = m.group(1)
            start = m.start()
            end = block_end(text, m.end() - 1)
            without = text[:start] + text[end:]
            # any usage in css (minus this block) or sources? exclude other @keyframes headers with same name
            other_kf_headers = len(re.findall(rf"@keyframes\s+{re.escape(name)}\b", without))
            uses = len(re.findall(rf"(?<![\w-]){re.escape(name)}(?![\w-])", without + "\n" + SRC_TEXT)) - other_kf_headers
            if uses == 0:
                css.write_text(without, encoding="utf-8")
                total_removed.append(f"{css.name}:{name}")
                changed = True
                break

print(f"removed {len(total_removed)} orphan keyframes:")
for r in total_removed:
    print("  -", r)
