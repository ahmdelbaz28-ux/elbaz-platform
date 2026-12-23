#!/usr/bin/env python3
"""YT PLAYLIST RELAY — fetch the channel playlist from a clean-egress machine
(GitHub Actions runner) and push verbatim rows to the Space's ingest endpoint.

WHY: HF Space egress to YouTube is throttled (429s) — GitHub runners are not.
The relay carries ONLY public data (video ids + titles YouTube shows to any
browser) and is authenticated with HMAC-SHA256(SYNC_INGEST_SECRET, body).

Usage:
  SYNC_INGEST_SECRET=... python3 scripts/yt_playlist_relay.py [--dry-run]

Sources (same layered order as the server watcher):
  1. InnerTube browse JSON (compact, throttling-resistant)
  2. Playlist page HTML (lockupViewModel / playlistVideoRenderer)
Merged by union, first non-empty title wins, unavailable-video titles dropped.
"""
import hashlib
import hmac
import json
import time
import os
import re
import sys
import urllib.request

PLAYLIST_ID = os.environ.get("YOUTUBE_PLAYLIST_ID", "PLeeb5_Qjhcgc")
# ✅ ROOT-CURE (2026-12-23, bridge lane outage): the default ingress URL used
# to be the raw *.hf.space origin. Measured live from the sandbox network,
# direct egress to the HF AWS ingress started hanging (TCP connect timeouts)
# while the canonical domain (Cloudflare-fronted) answers in ~1s — so every
# sandbox bridge push silently died in transport. The canonical domain is now
# the default; the raw origin stays as an automatic per-chunk fallback so a
# future edge problem can never take the lane down again.
INGEST_URL = os.environ.get(
    "YT_INGEST_URL",
    "https://ahmedelbaz.qzz.io/api/yt-sync/ingest",
)
INGEST_URL_FALLBACK = "https://ahmdelbaz28-ahmdrtap.hf.space/api/yt-sync/ingest"
SECRET = os.environ.get("SYNC_INGEST_SECRET", "")
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
VIDEO_ID_RE = re.compile(r"^[\w-]{11}$")
# ✅ ROOT-CURE (2026-11-13): the relay fetches with hl=ar, so YouTube serves
# ARABIC placeholder titles ("فيديو خاص" / "فيديو محذوف" / "الفيديو غير متاح")
# for private/deleted videos — the English-only list let them through and the
# server published them as real lessons. Both languages are now filtered
# here AND again server-side (api/yt-sync-ingest.ts, defense in depth).
UNAVAILABLE_TITLES = (
    "private video", "deleted video", "unavailable", "video unavailable",
    "فيديو خاص", "فيديو محذوف", "الفيديو غير متاح", "هذا الفيديو غير متاح",
)
# Anti-replay: sign body + "." + ts and send the ts; the server rejects
# timestamps outside a 10-minute window.
TS_WINDOW_SECONDS = 600
# Payload chunking — the ingest schema caps a single push; a playlist larger
# than one chunk is pushed as several ordered requests instead of failing.
CHUNK_SIZE = 100


def http(url, data=None, headers=None, timeout=25):
    req = urllib.request.Request(url, data=data, headers={"User-Agent": UA, **(headers or {})})
    return urllib.request.urlopen(req, timeout=timeout)


def _title_from_runs(t):
    if isinstance(t.get("runs"), list) and t["runs"]:
        return t["runs"][0].get("text", "")
    return None


def _title_of(node):
    """Direct title string attached to this InnerTube node, if any."""
    if not isinstance(node, dict):
        return None
    t = node.get("title")
    if not isinstance(t, dict):
        return None
    if isinstance(t.get("content"), str):
        return t["content"]
    return _title_from_runs(t)


def _find_title(node):
    """First title string found in an InnerTube subtree (depth-first)."""
    direct = _title_of(node)
    if direct:
        return direct
    if isinstance(node, dict):
        for v in node.values():
            r = _find_title(v)
            if r:
                return r
    elif isinstance(node, list):
        for c in node:
            r = _find_title(c)
            if r:
                return r
    return None


def _collect_lockup(lv, out, seen):
    vid = lv.get("contentId")
    if isinstance(vid, str) and VIDEO_ID_RE.match(vid) and vid not in seen:
        seen.add(vid)
        out.append({"videoId": vid, "title": _find_title(lv) or ""})


def _collect_renderer(pr, out, seen):
    if isinstance(pr, dict) and isinstance(pr.get("videoId"), str) and pr["videoId"] not in seen:
        seen.add(pr["videoId"])
        out.append({"videoId": pr["videoId"], "title": _find_title(pr) or ""})


def _walk_innertube(node, out, seen):
    """Depth-first walk collecting lockupViewModel / playlistVideoRenderer rows."""
    if isinstance(node, list):
        for c in node:
            _walk_innertube(c, out, seen)
        return
    if not isinstance(node, dict):
        return
    lv = node.get("lockupViewModel")
    if isinstance(lv, dict):
        _collect_lockup(lv, out, seen)
    pr = node.get("playlistVideoRenderer")
    if isinstance(pr, dict):
        _collect_renderer(pr, out, seen)
    for v in node.values():
        if isinstance(v, (dict, list)):
            _walk_innertube(v, out, seen)


def parse_innertube():
    body = json.dumps({
        "context": {"client": {"clientName": "WEB", "clientVersion": "2.20241001.00.00", "hl": "ar", "gl": "EG"}},
        "browseId": "VL" + PLAYLIST_ID,
    }).encode()
    try:
        with http(
            "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false",
            data=body,
            headers={"Content-Type": "application/json", "Accept-Language": "ar,en;q=0.8"},
        ) as res:
            payload = json.loads(res.read().decode())
    except Exception as exc:
        print(f"innertube fetch failed: {exc}")
        return []
    out, seen = [], set()
    _walk_innertube(payload, out, seen)
    return out


def _decode_title(raw):
    """JSON-decode an escaped YouTube title, falling back to &-unescaping."""
    if not raw:
        return ""
    try:
        return json.loads(f'"{raw}"')
    except Exception:
        return raw.replace("\\u0026", "&")


def _parse_lockup_blocks(html, out, seen):
    for block in html.split('"lockupViewModel"')[1:]:
        vid = re.search(r'"contentId":"([\w-]{11})"', block) or re.search(r"/watch\?v=([\w-]{11})", block)
        if not vid or vid.group(1) in seen:
            continue
        raw = re.search(r'"title":\{"content":"((?:[^"\\]|\\.)*)"', block)
        title = _decode_title(raw.group(1) if raw else "")
        seen.add(vid.group(1))
        out.append({"videoId": vid.group(1), "title": title})


def _parse_renderer_blocks(html, out, seen):
    for block in html.split('"playlistVideoRenderer"')[1:]:
        vid = re.search(r'"videoId":"([\w-]{11})"', block)
        if vid and vid.group(1) not in seen:
            raw = re.search(r'"title":\{"runs":\[\{"text":"((?:[^"\\]|\\.)*)"\}\]', block)
            title = _decode_title(raw.group(1) if raw else "")
            seen.add(vid.group(1))
            out.append({"videoId": vid.group(1), "title": title})


def parse_html():
    try:
        with http(f"https://www.youtube.com/playlist?list={PLAYLIST_ID}&hl=ar") as res:
            html = res.read().decode("utf-8", "replace")
    except Exception as exc:
        print(f"html fetch failed: {exc}")
        return []
    out, seen = [], set()
    _parse_lockup_blocks(html, out, seen)
    if out:
        return out
    _parse_renderer_blocks(html, out, seen)
    return out


def merge(*sources):
    out, seen = [], set()
    for src in sources:
        for row in src:
            vid = row.get("videoId")
            if not vid or not VIDEO_ID_RE.match(vid) or vid in seen:
                continue
            title = (row.get("title") or "").strip()
            if not title:
                continue
            seen.add(vid)
            out.append({"videoId": vid, "title": title})
    return out


def first_video_cover(videos):
    """✅ ROOT-CURE (2026-12-23, stale course cover): hash the FIRST video's
    thumbnail BYTES (sha256, first 16 hex) so the server can detect an art
    change under the SAME video id — URL-equality never sees it, and ytimg's
    long-lived caching kept the site on the old poster forever. The cover is
    stored as `<ytimg-url>?v=<hash>`: a new hash = a new URL = a real fetch.
    Tries maxresdefault first (the crisp course poster); a 404 (HTTPError) or
    a suspiciously tiny payload (YouTube's gray placeholder) steps down to
    hqdefault, which always exists. Returns None when ytimg is unreachable —
    the server then keeps its legacy URL-identity lane (no churn, no wrong
    data)."""
    if not videos:
        return None
    vid = videos[0]["videoId"]
    for variant, kind in (("maxresdefault", "maxres"), ("hqdefault", "hq")):
        try:
            with http(f"https://i.ytimg.com/vi/{vid}/{variant}.jpg", timeout=20) as res:
                data = res.read()
            if kind == "maxres" and len(data) < 700:
                continue  # gray placeholder served with a 200 — step down
            digest = hashlib.sha256(data).hexdigest()[:16]
            print(f"cover hash ({kind}): {digest} ({len(data)} bytes)")
            return {"videoId": vid, "hash": digest, "variant": kind}
        except Exception as exc:
            print(f"cover fetch failed ({variant}): {exc}")
    return None


def main():
    videos = merge(parse_innertube(), parse_html())
    videos = [
        v for v in videos
        if not any(marker in v["title"].lower() for marker in UNAVAILABLE_TITLES)
    ]
    print(f"parsed {len(videos)} videos from playlist {PLAYLIST_ID}")
    for i, v in enumerate(videos, 1):
        print(f"  {i}. {v['videoId']} | {v['title']}")

    if not videos:
        print("ERROR: zero videos parsed — relay aborts (never push an empty list)")
        sys.exit(2)

    # Content-hash of the first video's thumbnail (stale-cover root cure).
    cover = first_video_cover(videos)
    if not cover:
        print("cover hash unavailable (ytimg dark) — pushing without a cover hint")

    if "--dry-run" in sys.argv:
        print("dry-run — not posting")
        return

    if len(SECRET) < 16:
        print("ERROR: SYNC_INGEST_SECRET missing/short")
        sys.exit(3)

    failed = False
    for start in range(0, len(videos), CHUNK_SIZE):
        chunk = videos[start:start + CHUNK_SIZE]
        payload = {"videos": chunk, "source": "gh-actions"}
        if cover:
            payload["cover"] = cover
        body = json.dumps(
            payload,
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")
        ts = str(int(time.time() * 1000))
        sig = hmac.new(SECRET.encode(), body + b"." + ts.encode(), hashlib.sha256).hexdigest()
        push_headers = {
            "Content-Type": "application/json",
            "x-sync-signature": sig,
            "x-sync-ts": ts,
            # shield middleware requires the platform host on server-to-server calls
            "x-forwarded-host": "ahmedelbaz.qzz.io",
        }
        # ✅ ROOT-CURE (2026-12-23): per-chunk fallback — the canonical domain
        # first, then the raw HF origin. The signature covers body+ts only, so
        # the same signed request is valid against both ingress URLs while the
        # ts stays inside the 10-minute window.
        for url in (INGEST_URL, INGEST_URL_FALLBACK):
            try:
                with http(url, data=body, headers=push_headers) as res:
                    status_line = f"ingest status: {res.status} via {url.split('/')[2]} (videos {start + 1}-{start + len(chunk)})"
                    print(status_line)
                    print(res.read().decode()[:600])
                break
            except Exception as exc:
                print(f"WARN: ingest POST to {url.split('/')[2]} failed: {exc}")
                if url == INGEST_URL_FALLBACK:
                    print(f"ERROR: ingest POST failed on both ingress URLs")
                    failed = True
    if failed:
        sys.exit(4)


if __name__ == "__main__":
    main()
