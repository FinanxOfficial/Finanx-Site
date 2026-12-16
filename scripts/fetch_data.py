#!/usr/bin/env python3
"""
Finanx data pipeline.

Pulls daily OHLCV and company fundamentals from yfinance and writes compact
JSON snapshots consumed by the static PWA. Runs on a schedule through GitHub
Actions; can also be run locally:  python scripts/fetch_data.py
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

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
HIST = DATA / "history"

# Scored equities, grouped by sector for the screener.
STOCKS = {
    "Technology": ["AAPL", "MSFT", "NVDA", "GOOGL", "META", "AVGO", "AMD", "CRM", "ORCL", "ADBE", "NFLX", "CSCO"],
    "Consumer": ["AMZN", "TSLA", "WMT", "COST", "HD", "MCD", "NKE", "PG", "KO", "PEP"],
    "Financials": ["JPM", "BAC", "GS", "V", "MA", "AXP", "BLK"],
    "Healthcare": ["UNH", "JNJ", "LLY", "PFE", "ABBV", "MRK", "TMO"],
    "Energy": ["XOM", "CVX", "COP", "SLB"],
    "Industrials": ["CAT", "BA", "HON", "GE", "UPS", "LMT"],
    "Communication": ["DIS", "VZ", "T", "TMUS"],
    "Utilities": ["NEE", "DUK", "SO"],
    "Materials": ["LIN", "FCX", "SHW"],
    "Real Estate": ["AMT", "PLD", "SPG"],
    "Semiconductors": ["INTC", "MU", "QCOM", "TXN", "LRCX"],
}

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
    # Yahoo occasionally drops a ticker from a large batch, so retry the gaps.
    frames = download_batch(symbols)
    for attempt in range(2):
        missing = [sym for sym in symbols if sym not in frames]
        if not missing:
            break
        print(f"retrying {len(missing)} missing series: {' '.join(missing)}", file=sys.stderr)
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
    return out


def fetch_info(symbol, retries=2):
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


def main():
    # --lite refreshes quotes, scores and breadth only: small, fast commits for
    # the intraday schedule. Full runs rewrite price history and profiles.
    lite = "--lite" in sys.argv
    DATA.mkdir(parents=True, exist_ok=True)
    HIST.mkdir(parents=True, exist_ok=True)

    all_stocks = [(sym, sector) for sector, syms in STOCKS.items() for sym in syms]
    stock_meta = {sym: {"symbol": sym, "sector": sector, "kind": "stock"} for sym, sector in all_stocks}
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
            print(f"  missing history: {sym}", file=sys.stderr)
            continue
        quotes[sym] = summarize(df, meta)
        hist = {
            "symbol": sym,
            "dates": [d.strftime("%Y-%m-%d") for d in df.index],
            "open": [clean(v, 2) for v in df["Open"].tolist()],
            "high": [clean(v, 2) for v in df["High"].tolist()],
            "low": [clean(v, 2) for v in df["Low"].tolist()],
            "close": [clean(v, 2) for v in df["Close"].tolist()],
            "volume": [int(v) if math.isfinite(float(v)) else 0 for v in df["Volume"].fillna(0).tolist()],
        }
        if not lite:
            write_json(HIST / f"{sym.replace('^', '_')}.json", hist)

    # Fundamentals for scored equities
    profiles = {}
    for sym, sector in ([] if lite else all_stocks):
        if sym not in quotes:
            continue
        info = fetch_info(sym)
        prof = profile_payload(sym, info, quotes[sym]["name"])
        prof.setdefault("sector", sector)
        prof["symbol"] = sym
        profiles[sym] = prof
        print(f"  profile {sym}: {len(prof.get('longBusinessSummary') or '')} chars")

    stocks = [quotes[s] for s, _ in all_stocks if s in quotes]
    for q in stocks:
        p = profiles.get(q["symbol"], {})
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

    # Breadth from the scored universe only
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
        },
    }

    status_payload = {
        "generatedAt": generated,
        "source": "yfinance",
        "stocks": len(stocks),
        "indices": len(indices),
        "historyDays": quotes.get("SPY", {}).get("bars"),
        "universe": len(stocks),
    }

    size_index = write_json(DATA / "index.json", index_payload)
    if not lite:
        write_json(DATA / "fundamentals.json", {"generatedAt": generated, "profiles": profiles})
    write_json(DATA / "status.json", status_payload)

    print(f"wrote {len(stocks)} stocks, {len(indices)} indices, {len(profiles)} profiles")
    print(f"index.json {size_index / 1024:.0f} KB · generated {generated}")


if __name__ == "__main__":
    main()
