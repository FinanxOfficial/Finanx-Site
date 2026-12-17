#!/usr/bin/env python3
"""
Market news ingest for Finanx.

Pulls finance headlines from publisher RSS feeds, keeps the ones that carry a
usable image, resolves any ticker symbols they mention against the scanned
universe, and writes a compact snapshot to data/news.json.

Only headline, standfirst, image and attribution are stored. The article body
is never copied: readers are sent to the publisher for the full story.
"""

from __future__ import annotations

import hashlib
import html
import json
import re
import sys
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
OUT = DATA / "news.json"

USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
)

# Only feeds whose images allow direct download: hotlink-protected CDNs would
# leave the cards blank, so they are deliberately excluded.
FEEDS = (
    ("MarketWatch", "https://feeds.content.dowjones.io/public/rss/mw_topstories"),
    ("Fortune", "https://fortune.com/feed/"),
    ("New York Times", "https://rss.nytimes.com/services/xml/rss/nyt/Business.xml"),
)

NS = {
    "media": "http://search.yahoo.com/mrss/",
    "dc": "http://purl.org/dc/elements/1.1/",
    "content": "http://purl.org/rss/1.0/modules/content/",
}

TAG_RE = re.compile(r"<[^>]+>")

# Tokens that look like tickers but are ordinary words in headlines.
STOP = {
    "A", "AI", "ALL", "AM", "AN", "AND", "AS", "AT", "BE", "BY", "CEO", "CFO", "CPI", "EU",
    "FED", "FOR", "GDP", "GET", "GO", "HAS", "HOW", "IN", "IPO", "IS", "IT", "KEY", "NEW",
    "NOT", "NOW", "OF", "ON", "OR", "OUT", "PM", "Q1", "Q2", "Q3", "Q4", "SEC", "SO", "THE",
    "TO", "UK", "UP", "US", "WAR", "WHY", "YOU",
}


def clean(text: str | None) -> str:
    if not text:
        return ""
    stripped = TAG_RE.sub(" ", text)
    return re.sub(r"\s+", " ", html.unescape(stripped)).strip()


def fetch(url: str, timeout: int = 12) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/rss+xml, application/xml"})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return response.read()


IMG_DIR = ROOT / "assets" / "news"
IMG_WIDTH = 720


def localise_image(url: str | None, story_id: str) -> str | None:
    """Download a publisher image so hotlink protection cannot blank the card."""
    if not url:
        return None
    try:
        from io import BytesIO

        from PIL import Image

        request = urllib.request.Request(url, headers={
            "User-Agent": USER_AGENT,
            "Accept": "image/avif,image/webp,image/jpeg,image/png,*/*",
        })
        with urllib.request.urlopen(request, timeout=20) as response:
            raw = response.read(4_000_000)
            if not (response.headers.get("Content-Type") or "").startswith("image"):
                return url
        img = Image.open(BytesIO(raw))
        img = img.convert("RGB")
        if img.width > IMG_WIDTH:
            height = round(img.height * IMG_WIDTH / img.width)
            img = img.resize((IMG_WIDTH, height), Image.LANCZOS)
        IMG_DIR.mkdir(parents=True, exist_ok=True)
        target = IMG_DIR / f"{story_id}.jpg"
        img.save(target, "JPEG", quality=78, optimize=True, progressive=True)
        return f"assets/news/{target.name}"
    except Exception:
        return url


def image_of(item: ET.Element) -> str | None:
    for node in item.findall("media:content", NS) + item.findall("media:thumbnail", NS):
        url = node.get("url")
        if url and url.startswith("http"):
            return url
    for enclosure in item.findall("enclosure"):
        if (enclosure.get("type") or "").startswith("image") and enclosure.get("url"):
            return enclosure.get("url")
    # Some feeds inline the picture in the description.
    raw = item.findtext("description") or ""
    match = re.search(r'<img[^>]+src="([^"]+)"', raw)
    return match.group(1) if match else None


def published_of(item: ET.Element) -> str:
    raw = (item.findtext("pubDate") or "").strip()
    if raw:
        try:
            return parsedate_to_datetime(raw).astimezone(timezone.utc).isoformat()
        except Exception:
            pass
    raw = (item.findtext("{http://purl.org/dc/elements/1.1/}date") or "").strip()
    if raw:
        try:
            return datetime.fromisoformat(raw.replace("Z", "+00:00")).astimezone(timezone.utc).isoformat()
        except Exception:
            pass
    return datetime.now(timezone.utc).isoformat()


def load_symbols() -> set[str]:
    path = DATA / "index.json"
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return set()
    symbols = {row.get("symbol") for row in payload.get("stocks", []) if row.get("symbol")}
    return {sym for sym in symbols if isinstance(sym, str) and 1 < len(sym) <= 5}


def tickers_in(text: str, known: set[str]) -> list[str]:
    found: list[str] = []
    for token in re.findall(r"\$?\b([A-Z]{1,5})\b", text):
        if token in STOP:
            continue
        if token in known and token not in found:
            found.append(token)
        if len(found) >= 5:
            break
    return found


def parse_feed(name: str, url: str) -> list[dict]:
    try:
        raw = fetch(url)
    except Exception as exc:
        print(f"  {name} unavailable: {exc}", file=sys.stderr)
        return []
    try:
        root = ET.fromstring(raw)
    except ET.ParseError as exc:
        print(f"  {name} unparseable: {exc}", file=sys.stderr)
        return []
    items: list[dict] = []
    for entry in root.iter("item"):
        title = clean(entry.findtext("title"))
        link = (entry.findtext("link") or "").strip()
        if not title or not link.startswith("http"):
            continue
        summary = clean(entry.findtext("description"))[:600]
        image = image_of(entry)
        author = clean(entry.findtext("dc:creator", namespaces=NS)) or clean(entry.findtext("author"))
        items.append(
            {
                "id": hashlib.sha1(link.encode("utf-8")).hexdigest()[:12],
                "title": title,
                "summary": summary,
                "url": link,
                "publisher": name,
                "author": author,
                "publishedAt": published_of(entry),
                "image": image,
            }
        )
    return items


def main() -> None:
    known = load_symbols()
    seen: set[str] = set()
    merged: list[dict] = []
    for name, url in FEEDS:
        fresh = parse_feed(name, url)[:16]
        print(f"  {name}: {len(fresh)} items")
        for item in fresh:
            key = item["url"].split("?")[0].rstrip("/")
            if key in seen:
                continue
            seen.add(key)
            text = f"{item['title']} {item['summary']}"
            item["tickers"] = tickers_in(text, known)
            merged.append(item)

    merged.sort(key=lambda row: row.get("publishedAt") or "", reverse=True)
    merged = merged[:48]

    for row in merged:
        row["image"] = localise_image(row.get("image"), row["id"])
    keep = {f"{row['id']}.jpg" for row in merged if (row.get("image") or "").startswith("assets/news/")}
    if IMG_DIR.exists():
        for stale in IMG_DIR.glob("*.jpg"):
            if stale.name not in keep:
                stale.unlink(missing_ok=True)

    payload = {
        "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "source": "rss",
        "items": merged,
    }
    OUT.write_text(json.dumps(payload, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
    pictured = sum(1 for row in merged if row.get("image"))
    print(f"news.json {OUT.stat().st_size / 1024:.0f} KB · {len(merged)} stories · {pictured} with images")


if __name__ == "__main__":
    main()
