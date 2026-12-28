#!/usr/bin/env python3
"""Safely remove provably-dead CSS class rules from src/index.css and
src/elite-animations.css using span-cutting (never rebuilds braces).

- Only cuts a rule when EVERY class in its (single) selector is verified dead.
- Selector LISTS with any live part are left untouched (partial cleanups of
  the reduced-motion lists were applied manually).
- Comments immediately preceding a fully-removed rule are cut too (they only
  describe the dead rule; block comments are detected by scanning backwards).
Run scripts/prune-orphan-keyframes.py afterwards, then verify with
python3 scripts/css-usage-check.py.
"""
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parent.parent
DEAD = {
    "animate-fade-in-up", "animate-float-bounce", "animate-float-down",
    "animate-float-drift", "animate-float-icon", "animate-float-pulse",
    "animate-float-rotate", "animate-float-scale", "animate-float-slow",
    "animate-float-up", "animate-float-wave", "animate-pulse-glow",
    "animate-stream-fade", "border-hud", "btn-secondary", "card-hover-scale",
    "count-up", "cta-gradient", "delay-100", "delay-200", "delay-300",
    "delay-400", "delay-500", "delay-600", "delay-700", "delay-800",
    "footer-glow-text", "glass-card", "hero-bg-image", "hero-glow",
    "hero-image-display", "hero-image-glow-ring", "hero-image-shimmer",
    "hero-image-wrapper", "logo-3d-container", "logo-carousel", "reveal-blur",
    "ripple-effect", "skeleton-pulse", "skip-link", "testimonial-enter",
    "text-neon", "text-orange-400",
    "animated-border", "bento-grid-cols-2", "bento-grid-cols-4",
    "counter-digit", "cursor-glow", "drag-handle", "drag-over",
    "floating-badge", "glitch-text", "glow-ring", "hover-lift",
    "icon-3d-flip", "icon-bounce-in", "icon-morph", "icon-orbit",
    "icon-pulse-ring", "icon-spin-hover", "icon-trail", "inline-editable",
    "logo-badge", "logo-img", "neon-divider", "parallax-layer",
    "preview-frame", "preview-frame-dot", "preview-frame-header",
    "progress-fill", "section-header-glow", "stagger-children",
    "text-reveal", "toast-enter", "toast-exit", "wave-animation",
}

CSS_FILES = [ROOT / "src/index.css", ROOT / "src/elite-animations.css"]


def find_block_end(text: str, brace: int) -> int:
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
    raise ValueError("unbalanced braces")


def classes_of(selector: str):
    return set(re.findall(r"\.([A-Za-z][A-Za-z0-9_-]+)", selector))


def process(text: str, removed: list):
    """Return text with fully-dead top-level rules cut. Recurses into @media."""
    out_spans = []  # (start, end) spans to delete, computed left to right
    i = 0
    n = len(text)
    while i < n:
        brace = text.find("{", i)
        if brace == -1:
            break
        header = text[i:brace]
        stripped = header.strip()
        end = find_block_end(text, brace)
        if stripped.startswith("@media") or stripped.startswith("@supports"):
            inner_start = brace + 1
            inner_end = end - 1
            inner = text[inner_start:inner_end]
            new_inner = process(inner, removed)
            if new_inner != inner:
                out_spans.append((inner_start, inner_end, new_inner))
            i = end
        elif stripped.startswith("@"):
            i = end
        else:
            sel_no_comments = re.sub(r"/\*.*?\*/", "", header, flags=re.S).strip()
            parts = [p.strip() for p in sel_no_comments.split(",") if p.strip()]
            if parts and all(classes_of(p) and classes_of(p) <= DEAD for p in parts):
                # cut this whole rule
                out_spans.append((i, end, ""))
                removed.append(sel_no_comments[:90])
                # also swallow an immediately-preceding block comment
                out_start = i
                m = re.search(r"/\*[^*]*\*/\s*$", text[:i])
                if m:
                    out_start = m.start()
                    # keep ONE preceding blank line boundary tidy
                out_spans[-1] = (out_start, end, "")
                i = end
            else:
                i = end
    # apply spans (non-overlapping, ordered)
    if not out_spans:
        return text
    result = []
    pos = 0
    for start, end, repl in out_spans:
        result.append(text[pos:start])
        result.append(repl)
        pos = end
    result.append(text[pos:])
    return "".join(result)


total = 0
for css in CSS_FILES:
    src = css.read_text(encoding="utf-8")
    removed: list = []
    new = process(src, removed)
    css.write_text(new, encoding="utf-8")
    total += len(removed)
    print(f"{css.name}: {len(src)} -> {len(new)} bytes, {len(removed)} rules cut")
    # sanity: brace balance
    depth = 0
    neg = 0
    for ch in new:
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth < 0:
                neg += 1
                depth = 0
    print(f"   brace balance: final={depth} negative={neg}")
print("total rules cut:", total)
