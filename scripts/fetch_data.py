#!/usr/bin/env python3
"""
Finanx data pipeline.

Pulls daily OHLCV and company fundamentals from yfinance and writes compact
JSON snapshots consumed by the static PWA. Runs on a schedule through GitHub
Actions; can also be run locally:  python scripts/fetch_data.py

The scanned universe is resolved fresh each run from live index membership,
the persisted discovery registry and Yahoo's own screeners, so the product
keeps widening its coverage instead of scanning a fixed list.
"""

from __future__ import annotations

import json
import math
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd
import yfinance as yf

sys.path.insert(0, str(Path(__file__).resolve().parent))

from universe_seed import discover_from_listings, normalise_sector, resolve_universe, save_registry  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
HIST = DATA / "history"

INDICES = {
    "^GSPC": "S&P 500",
    "^IXIC": "Nasdaq Composite",
    "^DJI": "Dow Jones",
    "^RUT": "Russell 2000",
    "^VIX": "Volatility Index",
}

SECTORS = {
    "XLK": "Technology",
    "XLF": "Financials",
    "XLV": "Healthcare",
    "XLY": "Consumer Disc.",
    "XLP": "Consumer Staples",
    "XLE": "Energy",
    "XLI": "Industrials",
    "XLC": "Communication",
    "XLU": "Utilities",
    "XLB": "Materials",
    "XLRE": "Real Estate",
}

MARKET_ETFS = {
    "SPY": "S&P 500 ETF",
    "QQQ": "Nasdaq 100 ETF",
}

PERIOD = "2y"
BATCH_SIZE = 60
PROFILE_BUDGET = int(os.environ.get("FINANX_PROFILE_BUDGET", "1200"))


def clean(value, digits=4):
    """JSON-safe number."""
    if value is None:
        return None
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(f):
        return None
    return round(f, digits)


def pct_change(series: pd.Series, days: int):
    if len(series) <= days:
        return None
    past = series.iloc[-days - 1]
    if not past or not math.isfinite(float(past)):
        return None
    return clean((series.iloc[-1] / past - 1) * 100, 2)


def frame_from_batch(raw: pd.DataFrame, symbol: str):
    try:
        if isinstance(raw.columns, pd.MultiIndex):
            if symbol not in raw.columns.get_level_values(0):
                return None
            df = raw[symbol].copy()
        else:
            df = raw.copy()
    except Exception:
        return None
    df = df.dropna(subset=["Close"])
    if df.empty:
        return None
    return df


def write_json(path: Path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as fh:
        json.dump(payload, fh, separators=(",", ":"), allow_nan=False)
    return path.stat().st_size


def download_batch(symbols):
    """One batched download; returns {symbol: frame} for whatever came back."""
    frames = {}
    if not symbols:
        return frames
    try:
        raw = yf.download(
            symbols,
            period=PERIOD,
            interval="1d",
            group_by="ticker",
            auto_adjust=True,
            progress=False,
            threads=True,
        )
    except Exception as exc:  # pragma: no cover - network
        print(f"batch download failed: {exc}", file=sys.stderr)
        return frames
    for sym in symbols:
        df = frame_from_batch(raw, sym)
        if df is not None and len(df) > 60:
            frames[sym] = df
    return frames


def build_frames(symbols):
    """Chunked, with retries for anything Yahoo drops from a batch."""
    frames = {}
    chunks = [symbols[i:i + BATCH_SIZE] for i in range(0, len(symbols), BATCH_SIZE)]
    for index, chunk in enumerate(chunks, 1):
        got = download_batch(chunk)
        frames.update(got)
        print(f"  batch {index}/{len(chunks)}: {len(got)}/{len(chunk)} series")

    for attempt in range(2):
        missing = [sym for sym in symbols if sym not in frames]
        if not missing:
            break
        print(f"retrying {len(missing)} missing series", file=sys.stderr)
        time.sleep(2 + attempt * 2)
        frames.update(download_batch(missing))
    return frames


def summarize(df: pd.DataFrame, meta: dict):
    close = df["Close"].astype(float)
    volume = df["Volume"].astype(float)
    last = float(close.iloc[-1])
    prev = float(close.iloc[-2]) if len(close) > 1 else last
    year = close.iloc[-252:] if len(close) > 252 else close
    spark = [clean(v, 2) for v in close.iloc[-90:].tolist()]
    year_ago = close.iloc[-253] if len(close) > 253 else close.iloc[0]

    out = {
        "symbol": meta["symbol"],
        "name": meta.get("name") or meta["symbol"],
        "price": clean(last, 2),
        "prevClose": clean(prev, 2),
        "change": clean(last - prev, 2),
        "changePct": clean((last / prev - 1) * 100, 2) if prev else 0.0,
        "open": clean(df["Open"].iloc[-1], 2),
        "dayHigh": clean(df["High"].iloc[-1], 2),
        "dayLow": clean(df["Low"].iloc[-1], 2),
        "volume": int(volume.iloc[-1]) if volume.iloc[-1] == volume.iloc[-1] else None,
        "avgVolume": int(volume.iloc[-30:].mean()) if len(volume) >= 5 else None,
        "ret1w": pct_change(close, 5),
        "ret1m": pct_change(close, 21),
        "ret3m": pct_change(close, 63),
        "ret6m": pct_change(close, 126),
        "ret1y": clean((last / float(year_ago) - 1) * 100, 2) if year_ago else None,
        "high52": clean(float(year.max()), 2),
        "low52": clean(float(year.min()), 2),
        "spark": spark,
        "lastDate": df.index[-1].strftime("%Y-%m-%d"),
        "bars": int(len(close)),
    }
    if meta.get("kind"):
        out["kind"] = meta["kind"]
    if meta.get("sector"):
        out["sector"] = meta["sector"]
    if meta.get("discoveredAt"):
        out["discoveredAt"] = meta["discoveredAt"]
    return out


def fetch_info(symbol, retries=1):
    for attempt in range(retries + 1):
        try:
            info = yf.Ticker(symbol).get_info() or {}
            if info:
                return info
        except Exception as exc:  # pragma: no cover - network
            if attempt == retries:
                print(f"  info failed {symbol}: {exc}", file=sys.stderr)
    return {}


def profile_payload(symbol, info, fallback_name):
    keys = {
        "shortName": None,
        "longName": None,
        "sector": None,
        "industry": None,
        "country": None,
        "website": None,
        "fullTimeEmployees": None,
        "longBusinessSummary": None,
        "marketCap": None,
        "enterpriseValue": None,
        "trailingPE": None,
        "forwardPE": None,
        "priceToBook": None,
        "priceToSalesTrailing12Months": None,
        "enterpriseToEbitda": None,
        "profitMargins": None,
        "operatingMargins": None,
        "grossMargins": None,
        "returnOnEquity": None,
        "returnOnAssets": None,
        "revenueGrowth": None,
        "earningsGrowth": None,
        "totalRevenue": None,
        "revenuePerShare": None,
        "totalCash": None,
        "totalDebt": None,
        "debtToEquity": None,
        "currentRatio": None,
        "freeCashflow": None,
        "operatingCashflow": None,
        "beta": None,
        "dividendYield": None,
        "payoutRatio": None,
        "fiveYearAvgDividendYield": None,
        "trailingEps": None,
        "forwardEps": None,
        "targetMeanPrice": None,
        "targetHighPrice": None,
        "targetLowPrice": None,
        "recommendationKey": None,
        "recommendationMean": None,
        "numberOfAnalystOpinions": None,
        "heldPercentInstitutions": None,
        "sharesOutstanding": None,
        "fiftyDayAverage": None,
        "twoHundredDayAverage": None,
        "fiftyTwoWeekHigh": None,
        "fiftyTwoWeekLow": None,
        "averageVolume": None,
        "exDividendDate": None,
    }
    out = {}
    for key in keys:
        val = info.get(key)
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            out[key] = clean(val, 6)
        elif isinstance(val, str):
            out[key] = val.strip()[:3000] if key == "longBusinessSummary" else val.strip()[:160]
    out["name"] = out.get("longName") or out.get("shortName") or fallback_name
    return out


def previous_sectors():
    """Sector hints from the last published snapshot, for names not yet profiled."""
    path = DATA / "index.json"
    if not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        return {row["symbol"]: row.get("sector") for row in raw.get("stocks", []) if row.get("sector")}
    except Exception:
        return {}


def previous_quotes():
    path = DATA / "index.json"
    if not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        return {row["symbol"]: row for row in raw.get("stocks", [])}
    except Exception:
        return {}


def run_profile_backfill():
    """--profiles: enrich company profiles only, patching the published snapshot.

    Fundamentals are the slow, rate-limited part of a full run. This mode lets
    the schedule chip away at them without re-downloading price history, and it
    patches names, sectors and valuation fields into index.json so the site
    reflects each newly profiled company immediately.
    """
    index_path = DATA / "index.json"
    fundamentals_path = DATA / "fundamentals.json"
    if not index_path.exists():
        print("no index.json to enrich", file=sys.stderr)
        return

    index = json.loads(index_path.read_text(encoding="utf-8"))
    stocks = index.get("stocks", [])
    profiles = {}
    if fundamentals_path.exists():
        profiles = json.loads(fundamentals_path.read_text(encoding="utf-8")).get("profiles", {})

    pending = [row for row in stocks if row.get("symbol") and row["symbol"] not in profiles]
    print(f"profiles: {len(profiles)} cached, {len(pending)} pending")
    budget_end = time.time() + PROFILE_BUDGET
    added = 0

    for row in pending:
        if time.time() > budget_end:
            print("  profile budget reached", file=sys.stderr)
            break
        sym = row["symbol"]
        info = fetch_info(sym)
        if not info:
            time.sleep(1.2)
            continue
        prof = profile_payload(sym, info, row.get("name") or sym)
        prof["symbol"] = sym
        if prof.get("sector"):
            prof["sector"] = normalise_sector(prof["sector"])
        prof.setdefault("sector", row.get("sector"))
        profiles[sym] = prof
        added += 1
        # Patch the published row in place.
        if prof.get("sector"):
            row["sector"] = prof["sector"]
        row["name"] = prof.get("name") or row.get("name")
        row["pe"] = prof.get("trailingPE")
        row["fwdPe"] = prof.get("forwardPE")
        row["marketCap"] = prof.get("marketCap")
        row["divYield"] = prof.get("dividendYield")
        row["beta"] = prof.get("beta")
        row["targetMean"] = prof.get("targetMeanPrice")
        row["recKey"] = prof.get("recommendationKey")
        row["eps"] = prof.get("trailingEps")
        row["profitMargin"] = prof.get("profitMargins")
        row["revenueGrowth"] = prof.get("revenueGrowth")
        if added % 10 == 0:
            print(f"  profiled {added}…")
        time.sleep(0.4)

    generated = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    write_json(index_path, index)
    write_json(fundamentals_path, {"generatedAt": generated, "profiles": profiles})
    print(f"profiles: added {added}, total {len(profiles)}")


POOL = DATA / "pool"
POOL_BATCH = 200
POOL_PER_RUN = int(os.environ.get("FINANX_POOL_BATCHES", "10"))  # 10 x 200 = 2000 names per download


def stage_pool(known):
    """Stage reserve batches of new names for the browser to reveal.

    Each batch is 200 liquid US common stocks the universe does not hold yet,
    with a quote row and a price history file. The browser reveals the next
    batch the moment it finishes forecasting the current one, so growth is
    paced by the viewer rather than by the schedule. Batches are append-only.
    """
    POOL.mkdir(parents=True, exist_ok=True)
    manifest_path = POOL / "manifest.json"
    manifest = {"batches": [], "symbols": [], "rejected": []}
    if manifest_path.exists():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except Exception:
            pass
    staged = set(manifest.get("symbols", [])) | set(manifest.get("rejected", []))
    wanted = POOL_PER_RUN * POOL_BATCH
    # Over-ask: a share of listed names fail the liquidity screen.
    candidates = discover_from_listings(set(known) | staged, limit=wanted * 3)
    if not candidates:
        print("pool: no new listings")
        return
    frames = build_frames(list(candidates))
    rows = []
    rejected = []
    for sym, meta in candidates.items():
        df = frames.get(sym)
        if df is None or len(df) < 120:
            rejected.append(sym)
            continue
        q = summarize(df, {"symbol": sym, "name": meta.get("name"), "sector": None, "kind": "stock"})
        if not (q.get("price") or 0) >= 2 or not (q.get("avgVolume") or 0) >= 150_000:
            rejected.append(sym)
            continue
        hist = {
            "symbol": sym,
            "dates": [d.strftime("%Y-%m-%d") for d in df.index],
            "open": [clean(v, 2) for v in df["Open"].tolist()],
            "high": [clean(v, 2) for v in df["High"].tolist()],
            "low": [clean(v, 2) for v in df["Low"].tolist()],
            "close": [clean(v, 2) for v in df["Close"].tolist()],
            "volume": [int(v) if math.isfinite(float(v)) else 0 for v in df["Volume"].fillna(0).tolist()],
        }
        write_json(HIST / f"{sym}.json", hist)
        rows.append(q)
        if len(rows) >= wanted:
            break
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    for start in range(0, len(rows), POOL_BATCH):
        chunk = rows[start:start + POOL_BATCH]
        number = len(manifest["batches"]) + 1
        name = f"batch-{number:04d}.json"
        write_json(POOL / name, {"generatedAt": stamp, "stocks": chunk})
        manifest["batches"].append({"file": name, "count": len(chunk)})
        manifest["symbols"].extend(r["symbol"] for r in chunk)
    # Remember screened-out names so later runs never download them again.
    manifest["rejected"] = sorted(set(manifest.get("rejected", [])) | set(rejected))
    manifest["generatedAt"] = stamp
    write_json(manifest_path, manifest)
    print(f"pool: staged {len(rows)} names, {len(manifest['batches'])} batches total")


def main():
    # --lite refreshes quotes, scores and breadth only: small, fast commits for
    # the intraday schedule. Full runs rewrite price history and profiles.
    if "--pool" in sys.argv:
        registry = json.loads((DATA / "universe.json").read_text(encoding="utf-8")).get("symbols", [])
        known = {x if isinstance(x, str) else x.get("symbol") for x in registry}
        stage_pool(known)
        return
    if "--profiles" in sys.argv:
        run_profile_backfill()
        return
    lite = "--lite" in sys.argv
    DATA.mkdir(parents=True, exist_ok=True)
    HIST.mkdir(parents=True, exist_ok=True)

    print("resolving universe…")
    universe = resolve_universe(discover=not lite)
    print(f"universe: {len(universe)} symbols")

    sectors_cache = previous_sectors()
    for sym, meta in universe.items():
        if not meta.get("sector"):
            meta["sector"] = sectors_cache.get(sym)

    stock_meta = {
        sym: {
            "symbol": sym,
            "name": meta.get("name"),
            "sector": meta.get("sector"),
            "kind": "stock",
            "discoveredAt": meta.get("discoveredAt"),
        }
        for sym, meta in universe.items()
    }
    smoke_limit = int(os.environ.get("FINANX_UNIVERSE_LIMIT", "0"))
    if smoke_limit:
        stock_meta = dict(list(stock_meta.items())[:smoke_limit])
    index_meta = {sym: {"symbol": sym, "name": name, "kind": "index"} for sym, name in INDICES.items()}
    sector_meta = {sym: {"symbol": sym, "name": name, "kind": "sector"} for sym, name in SECTORS.items()}
    etf_meta = {sym: {"symbol": sym, "name": name, "kind": "etf"} for sym, name in MARKET_ETFS.items()}

    symbols = list(stock_meta) + list(index_meta) + list(sector_meta) + list(etf_meta)
    print(f"downloading {len(symbols)} symbols…")
    frames = build_frames(symbols)
    print(f"received {len(frames)} series")

    quotes = {}
    for sym, meta in {**stock_meta, **index_meta, **sector_meta, **etf_meta}.items():
        df = frames.get(sym)
        if df is None:
            continue
        quotes[sym] = summarize(df, meta)
        if lite:
            continue
        hist = {
            "symbol": sym,
            "dates": [d.strftime("%Y-%m-%d") for d in df.index],
            "open": [clean(v, 2) for v in df["Open"].tolist()],
            "high": [clean(v, 2) for v in df["High"].tolist()],
            "low": [clean(v, 2) for v in df["Low"].tolist()],
            "close": [clean(v, 2) for v in df["Close"].tolist()],
            "volume": [int(v) if math.isfinite(float(v)) else 0 for v in df["Volume"].fillna(0).tolist()],
        }
        write_json(HIST / f"{sym.replace('^', '_')}.json", hist)

    # Fundamentals: incremental, so a wider universe fills in over a few runs
    # instead of one enormous burst of requests.
    profiles = {}
    fundamentals_path = DATA / "fundamentals.json"
    if fundamentals_path.exists():
        # Cached profiles are reused on light runs too, so a quote refresh never
        # wipes valuation fields or company names from the published snapshot.
        try:
            profiles = json.loads(fundamentals_path.read_text(encoding="utf-8")).get("profiles", {})
        except Exception:
            profiles = {}

    if not lite:
        budget_end = time.time() + PROFILE_BUDGET
        pending = [sym for sym in stock_meta if sym in quotes and sym not in profiles]
        print(f"profiles: {len(profiles)} cached, {len(pending)} pending")
        for sym in pending:
            if time.time() > budget_end:
                print(f"  profile budget reached, {len(pending) - len(profiles)} deferred", file=sys.stderr)
                break
            info = fetch_info(sym)
            prof = profile_payload(sym, info, quotes[sym]["name"])
            prof["symbol"] = sym
            if prof.get("sector"):
                prof["sector"] = normalise_sector(prof["sector"])
            prof.setdefault("sector", stock_meta[sym].get("sector"))
            profiles[sym] = prof
        print(f"profiles: {len(profiles)} total")

    stocks = []
    for sym, meta in stock_meta.items():
        q = quotes.get(sym)
        if not q:
            continue
        p = profiles.get(sym, {})
        if p.get("sector"):
            q["sector"] = p["sector"]
        q.update(
            {
                "pe": p.get("trailingPE"),
                "fwdPe": p.get("forwardPE"),
                "marketCap": p.get("marketCap"),
                "divYield": p.get("dividendYield"),
                "beta": p.get("beta"),
                "targetMean": p.get("targetMeanPrice"),
                "recKey": p.get("recommendationKey"),
                "eps": p.get("trailingEps"),
                "profitMargin": p.get("profitMargins"),
                "revenueGrowth": p.get("revenueGrowth"),
            }
        )
        q["name"] = p.get("name") or q["name"]
        stocks.append(q)

    # Lite runs must not lose companies that simply had no fresh quote today.
    if lite:
        published = previous_quotes()
        seen = {q["symbol"] for q in stocks}
        for sym, row in published.items():
            if sym not in seen:
                stocks.append(row)

    # Breadth from the scanned universe
    advancers = sum(1 for q in stocks if (q.get("changePct") or 0) > 0)
    decliners = sum(1 for q in stocks if (q.get("changePct") or 0) < 0)
    above50 = 0
    counted = 0
    for q in stocks:
        df = frames.get(q["symbol"])
        if df is None or len(df) < 55:
            continue
        close = df["Close"].astype(float)
        counted += 1
        if float(close.iloc[-1]) > float(close.rolling(50).mean().iloc[-1]):
            above50 += 1

    indices = [quotes[s] for s in INDICES if s in quotes]
    sectors = []
    for sym, name in SECTORS.items():
        q = quotes.get(sym)
        if not q:
            continue
        sectors.append({**q, "name": name})

    discovered = [row for row in stocks if row.get("discoveredAt")]
    now = datetime.now(timezone.utc)
    generated = now.strftime("%Y-%m-%dT%H:%M:%SZ")

    index_payload = {
        "generatedAt": generated,
        "source": "yfinance",
        "indices": indices,
        "sectors": sectors,
        "stocks": stocks,
        "breadth": {
            "advancers": advancers,
            "decliners": decliners,
            "unchanged": max(0, len(stocks) - advancers - decliners),
            "above50dma": round(above50 / counted * 100, 1) if counted else None,
            "universe": len(stocks),
            "discovered": len(discovered),
            "thisRun": len(universe),
        },
    }

    status_payload = {
        "generatedAt": generated,
        "source": "yfinance",
        "stocks": len(stocks),
        "indices": len(indices),
        "historyDays": quotes.get("SPY", {}).get("bars"),
        "universe": len(universe),
        "discovered": len(discovered),
        "profiled": len(profiles),
        "lastDiscovery": max((row["discoveredAt"] for row in discovered), default=None),
    }

    size_index = write_json(DATA / "index.json", index_payload)
    if not lite:
        write_json(DATA / "fundamentals.json", {"generatedAt": generated, "profiles": profiles})
        save_registry(universe)
    write_json(DATA / "status.json", status_payload)

    print(f"wrote {len(stocks)} stocks, {len(indices)} indices, {len(profiles)} profiles")
    print(f"index.json {size_index / 1024:.0f} KB · generated {generated}")


if __name__ == "__main__":
    main()
