#!/usr/bin/env python3
"""Generate AVIF/WebP derivatives at display-appropriate sizes for the
homepage images flagged by PageSpeed (2026-12-28 PSI run).

Derivatives are NEW files; originals stay untouched as <picture> fallbacks,
so no visual behavior changes if a variant is ever missing.
Prints a table of before/after sizes for the report.
"""
from pathlib import Path
from PIL import Image, ImageOps

PUB = Path(__file__).resolve().parent.parent / "public"

def kb(p: Path) -> float:
    return p.stat().st_size / 1024

def gen(src: Path, widths, quality_webp=70, quality_avif=50, square_crop=None):
    """Generate -{w}.webp/.avif for each width. square_crop=(w,h) center-crops."""
    im = Image.open(src)
    out = []
    for w in widths:
        for ext, save_kwargs, q in (("webp", {"quality": quality_webp, "method": 6}, quality_webp),
                                    ("avif", {"quality": quality_avif}, quality_avif)):
            work = im
            # Center-crop to target aspect for square avatars/icons
            if square_crop:
                work = ImageOps.fit(work, square_crop, Image.LANCZOS, centering=(0.5, 0.42))
            ratio = w / work.width
            h = max(1, round(work.height * ratio))
            resized = work.resize((w, h), Image.LANCZOS)
            dst = src.with_name(f"{src.stem}-{w}.{ext}")
            if ext == "webp":
                resized.save(dst, "WEBP", **save_kwargs)
            else:
                resized.save(dst, "AVIF", **save_kwargs)
            out.append((dst.name, f"{w}x{h}", kb(dst)))
    return im.size, out

rows = []
print("Original dimensions + generated variants:\n")

specs = [
    # (file, widths, webp_q, avif_q, square_crop)
    ("hero-main.webp", [640, 960], 72, 52, None),
    ("etap-category.jpg", [640], 72, 52, None),
    ("course-etap.jpg", [800], 74, 54, None),
    ("course-powerfactory.jpg", [800], 74, 54, None),
    ("course-pvsyst.jpg", [800], 74, 54, None),
    ("course-skm.jpg", [800], 74, 54, None),
    ("course-cable.jpg", [800], 74, 54, None),
    ("article-etap-cover.jpg", [640], 72, 52, None),
    ("instructor-ahmed-elbaz.jpg", [224], 78, 56, (224, 224)),
    ("logo-circle.png", [96], 80, 60, (96, 96)),
]
for name, widths, wq, aq, sq in specs:
    src = PUB / name
    if not src.exists():
        print(f"!! missing {name}")
        continue
    (ow, oh), outs = gen(src, widths, wq, aq, sq)
    print(f"{name}: original {ow}x{oh} = {kb(src):.1f} KB")
    for n, dims, size in outs:
        print(f"    -> {n:44s} {dims:9s} {size:7.1f} KB")
    rows.append((name, outs))

# Software logos: resize by height 96 (displayed max-h-10 = 40px, 2x DPR = 80)
print("\nSoftware logos (height=96):")
for name in ["skm.png", "pvsyst.png", "powerfactory.png", "etap.png", "autocad.png", "matlab.png"]:
    src = PUB / "software-logos" / name
    if not src.exists():
        print(f"!! missing {name}")
        continue
    im = Image.open(src)
    h = 96
    w = max(1, round(im.width * h / im.height))
    for ext, q in (("webp", 80),):
        dst = src.with_name(f"{src.stem}-h96.{ext}")
        if im.mode in ("RGBA", "LA", "P"):
            im = im.convert("RGBA")
        resized = im.resize((w, h), Image.LANCZOS)
        resized.save(dst, "WEBP", quality=q, method=6)
        print(f"    {name} {im.width}x{im.height} {kb(src):.1f}KB -> {dst.name} {w}x{h} {kb(dst):.1f} KB")
