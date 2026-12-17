#!/usr/bin/env python3
"""
Universe resolution for the Finanx scanner.

The scanned universe is not a fixed list. It is assembled every run from:

  1. the live S&P 500 and Nasdaq-100 membership tables (so index changes are
     picked up automatically),
  2. everything already persisted in data/universe.json, including tickers
     discovered by earlier runs,
  3. fresh discoveries from the yfinance screeners (most active, gainers,
     losers) which surface names outside the large-cap indices.

If the membership tables cannot be reached, a static fallback of long-standing
large caps keeps the pipeline alive. The universe only ever grows, so a name
discovered once stays in the scan even after it drops out of an index.
"""

from __future__ import annotations

import io
import json
import re
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
REGISTRY = DATA / "universe.json"

SYMBOL_RE = re.compile(r"^[A-Z][A-Z.\-]{0,6}$")

# Long-standing large caps used only if the membership tables are unreachable.
FALLBACK = {
    "Technology": [
        "AAPL", "MSFT", "NVDA", "GOOGL", "META", "AVGO", "AMD", "CRM", "ORCL", "ADBE",
        "NFLX", "CSCO", "ACN", "IBM", "NOW", "INTU", "ADP", "AMAT", "PANW", "KLAC",
        "SNPS", "CDNS", "MSI", "ROP", "APH", "TEL", "FTNT", "ADI", "LRCX", "QCOM",
        "TXN", "INTC", "ON", "ASML", "SAP", "SHOP", "UBER", "ABNB", "DDOG", "CRWD",
        "SNOW", "WDAY", "DELL", "HPQ", "NTAP", "TER", "MPWR", "MCHP", "ARM", "PLTR",
        "AKAM", "GEN", "PAYX", "CTSH", "IT", "CDW", "GLW", "JBL", "TRMB", "ZBRA",
    ],
    "Consumer": [
        "AMZN", "TSLA", "WMT", "COST", "HD", "MCD", "NKE", "PG", "KO", "PEP",
        "TGT", "LOW", "SBUX", "MDLZ", "MO", "PM", "KHC", "GIS", "K", "HSY",
        "CL", "KMB", "CHD", "CLX", "EL", "KVUE", "YUM", "CMG", "DRI", "MAR",
        "HLT", "RCL", "CCL", "NCLH", "LULU", "ROST", "TJX", "BURL", "BBY", "DG",
        "DLTR", "KR", "SYY", "ADM", "STZ", "MNST", "KDP", "ETSY", "EBAY", "ULTA",
        "ORLY", "AZO", "GPC", "LKQ", "GM", "F", "BWA", "APTV", "HAS", "TPX",
    ],
    "Financials": [
        "JPM", "BAC", "GS", "V", "MA", "AXP", "BLK", "MS", "C", "WFC",
        "SCHW", "USB", "PNC", "TFC", "MTB", "FITB", "HBAN", "RF", "KEY", "CFG",
        "NTRS", "STT", "BK", "SPGI", "MCO", "MSCI", "ICE", "CME", "NDAQ", "CBOE",
        "COIN", "HOOD", "PYPL", "FI", "FIS", "GPN", "JKHY", "AIG", "MET", "PRU",
        "AFL", "ALL", "TRV", "PGR", "CB", "AON", "MMC", "AJG", "WTW", "HIG",
        "CINF", "WRB", "ACGL", "SYF", "COF", "IBKR", "RJF", "AMP", "BEN", "TROW",
        "IVZ", "APO", "KKR", "BX", "ARES", "BN",
    ],
    "Healthcare": [
        "UNH", "JNJ", "LLY", "PFE", "ABBV", "MRK", "TMO", "ABT", "DHR", "AMGN",
        "GILD", "ISRG", "VRTX", "REGN", "MDT", "SYK", "BSX", "ZBH", "BDX", "EW",
        "BAX", "HOLX", "ALGN", "DXCM", "IDXX", "ILMN", "CRL", "IQV", "WAT", "MTD",
        "RMD", "GEHC", "SNY", "NVS", "AZN", "GSK", "NVO", "BMY", "HUM", "CI",
        "CVS", "ELV", "MOH", "CNC", "HCA", "UHS", "LH", "DGX", "MCK", "COR",
        "CAH", "ZTS", "BMRN", "NBIX", "INCY", "JAZZ", "ALNY", "VTRS", "TEVA", "RVTY",
    ],
    "Energy": [
        "XOM", "CVX", "COP", "SLB", "EOG", "MPC", "PSX", "VLO", "OXY", "DVN",
        "FANG", "APA", "HAL", "BKR", "NOV", "FTI", "KMI", "WMB", "ET", "EPD",
        "MPLX", "PAA", "TRGP", "OKE", "LNG", "EQT", "CTRA", "DINO", "SUN", "UGI",
        "BP", "SHEL", "TTE", "SU", "CNQ",
    ],
    "Industrials": [
        "CAT", "BA", "HON", "GE", "UPS", "LMT", "RTX", "GD", "NOC", "LHX",
        "TDG", "HWM", "TXT", "AXON", "LDOS", "BAH", "MMM", "EMR", "ETN", "PH",
        "ROK", "AME", "ITW", "DOV", "IR", "XYL", "PNR", "SWK", "SNA", "FAST",
        "GWW", "BLDR", "MAS", "ALLE", "CARR", "OTIS", "JCI", "TT", "LII", "DE",
        "AGCO", "OSK", "PCAR", "CMI", "WAB", "CSX", "UNP", "NSC", "CP", "CNI",
        "CHRW", "EXPD", "FDX", "ODFL", "XPO", "SAIA", "JBHT", "RSG", "WM", "HII",
        "TTC", "GGG", "NDSN", "PNR",
    ],
    "Communication": [
        "DIS", "VZ", "T", "TMUS", "CMCSA", "CHTR", "EA", "TTWO", "RBLX", "WBD",
        "FOXA", "NWSA", "NYT", "OMC", "IPG", "MTCH", "LYV", "SPOT", "ROKU", "SIRI",
        "NXST", "TTD", "PARA",
    ],
    "Utilities": [
        "NEE", "DUK", "SO", "D", "AEP", "EXC", "XEL", "SRE", "PEG", "ED",
        "EIX", "PCG", "WEC", "ES", "AEE", "DTE", "PPL", "CMS", "CNP", "LNT",
        "EVRG", "PNW", "OGE", "NWE", "WTRG", "AWR", "NJR", "SWX",
    ],
    "Materials": [
        "LIN", "FCX", "SHW", "APD", "ECL", "DD", "DOW", "LYB", "CE", "PPG",
        "EMN", "ALB", "FMC", "IFF", "RPM", "AXTA", "CC", "HUN", "OLN", "WLK",
        "SXT", "IOSP", "MTX", "NEM", "AEM", "KGC", "PAAS", "RGLD", "MP", "SCCO",
        "RIO", "BHP", "VALE", "AA", "ATI", "RS", "STLD", "NUE", "CLF", "CMC",
    ],
    "Real Estate": [
        "AMT", "PLD", "SPG", "CCI", "EQIX", "PSA", "O", "WELL", "DLR", "AVB",
        "EQR", "VTR", "ARE", "BXP", "VNO", "KIM", "REG", "FRT", "HST", "DOC",
        "OHI", "SBAC", "IRM", "GLPI", "VICI", "WY", "AMH", "INVH", "ESS", "MAA",
        "UDR", "CPT", "AIV", "NNN", "ADC",
    ],
    "Semiconductors": [
        "MU", "TSM", "MRVL", "STM", "UMC", "ASX", "MKSI", "ONTO", "AMKR", "SLAB",
        "POWI", "DIOD", "VSH", "FORM", "COHU", "ACLS", "SITM", "ALGM", "TSEM", "AEIS",
    ],
}

INDEX_MEMBERSHIP = {
    "sp500": "https://en.wikipedia.org/wiki/List_of_S%26P_500_companies",
    "ndx": "https://en.wikipedia.org/wiki/Nasdaq-100",
}

# Sector labels yfinance uses, mapped onto the labels the UI filters by.
SECTOR_ALIASES = {
    "information technology": "Technology",
    "technology": "Technology",
    "communication services": "Communication",
    "communication": "Communication",
    "consumer discretionary": "Consumer",
    "consumer staples": "Consumer",
    "consumer": "Consumer",
    "financials": "Financials",
    "financial services": "Financials",
    "health care": "Healthcare",
    "healthcare": "Healthcare",
    "energy": "Energy",
    "industrials": "Industrials",
    "utilities": "Utilities",
    "materials": "Materials",
    "basic materials": "Materials",
    "real estate": "Real Estate",
    "semiconductors": "Semiconductors",
}


def normalise_sector(value):
    if not isinstance(value, str):
        return None
    key = value.strip().lower()
    if key in SECTOR_ALIASES:
        return SECTOR_ALIASES[key]
    return value.strip()[:32] or None


def valid_symbol(symbol):
    if not isinstance(symbol, str):
        return False
    sym = symbol.strip().upper()
    return bool(SYMBOL_RE.match(sym))


def _read_tables(url):
    """Fetch an HTML table set with a browser-ish user agent."""
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (compatible; FinanxBot/1.0)"})
    with urllib.request.urlopen(request, timeout=45) as response:
        html = response.read().decode("utf-8", "ignore")
    return pd.read_html(io.StringIO(html))


def load_index_membership():
    """Live S&P 500 + Nasdaq-100 membership with sector hints."""
    members = {}
    try:
        tables = _read_tables(INDEX_MEMBERSHIP["sp500"])
        table = max(tables, key=len)
        symbols_col = next(c for c in table.columns if "Symbol" in str(c))
        sector_col = next((c for c in table.columns if "GICS Sector" in str(c)), None)
        name_col = next((c for c in table.columns if "Security" in str(c) or "Company" in str(c)), None)
        for _, row in table.iterrows():
            sym = str(row[symbols_col]).strip().upper().replace(".", "-")
            if not valid_symbol(sym):
                continue
            members[sym] = {
                "symbol": sym,
                "name": str(row[name_col]).strip()[:80] if name_col is not None else None,
                "sector": normalise_sector(row[sector_col]) if sector_col is not None else None,
                "source": "sp500",
            }
    except Exception as exc:  # pragma: no cover - network
        print(f"  S&P 500 membership unavailable: {exc}", file=sys.stderr)

    try:
        tables = _read_tables(INDEX_MEMBERSHIP["ndx"])
        table = max(tables, key=len)
        symbols_col = next(c for c in table.columns if "Ticker" in str(c) or "Symbol" in str(c))
        sector_col = next((c for c in table.columns if "GICS Sector" in str(c) or "Sector" in str(c)), None)
        name_col = next((c for c in table.columns if "Company" in str(c)), None)
        for _, row in table.iterrows():
            sym = str(row[symbols_col]).strip().upper().replace(".", "-")
            if not valid_symbol(sym):
                continue
            members.setdefault(sym, {
                "symbol": sym,
                "name": str(row[name_col]).strip()[:80] if name_col is not None else None,
                "sector": normalise_sector(row[sector_col]) if sector_col is not None else None,
                "source": "ndx",
            })
    except Exception as exc:  # pragma: no cover - network
        print(f"  Nasdaq-100 membership unavailable: {exc}", file=sys.stderr)

    return members


def load_registry():
    if not REGISTRY.exists():
        return {}
    try:
        raw = json.loads(REGISTRY.read_text(encoding="utf-8"))
        return {row["symbol"]: row for row in raw.get("symbols", []) if valid_symbol(row.get("symbol"))}
    except Exception as exc:  # pragma: no cover - corrupt file
        print(f"  universe registry unreadable: {exc}", file=sys.stderr)
        return {}


def save_registry(universe):
    REGISTRY.parent.mkdir(parents=True, exist_ok=True)
    rows = sorted(
        (
            {
                "symbol": sym,
                "name": meta.get("name"),
                "sector": meta.get("sector"),
                "source": meta.get("source", "seed"),
                "discoveredAt": meta.get("discoveredAt"),
            }
            for sym, meta in universe.items()
        ),
        key=lambda r: r["symbol"],
    )
    payload = {
        "updatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "count": len(rows),
        "symbols": rows,
    }
    REGISTRY.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")


def discover_from_screeners(limit_per_query=50):
    """New names surfaced by Yahoo's own screens — genuine universe discovery.

    Several screens are combined so the universe keeps widening beyond the
    large-cap indices: momentum names, small caps, growth and short squeezes.
    Each query fails independently, so a blocked screen never stops the run.
    """
    found = {}
    queries = (
        "most_actives",
        "day_gainers",
        "day_losers",
        "small_cap_gainers",
        "aggressive_small_caps",
        "growth_technology_stocks",
        "undervalued_growth_stocks",
        "most_shorted_stocks",
    )
    try:
        from yfinance import screen as yf_screen
    except Exception:
        return found
    for query in queries:
        try:
            result = yf_screen(query, count=limit_per_query)
        except Exception as exc:  # pragma: no cover - network
            print(f"  screener {query} unavailable: {exc}", file=sys.stderr)
            continue
        quotes = result.get("quotes") if isinstance(result, dict) else None
        for quote in quotes or []:
            sym = str(quote.get("symbol") or "").strip().upper()
            if not valid_symbol(sym) or quote.get("quoteType") not in (None, "EQUITY"):
                continue
            price = quote.get("regularMarketPrice")
            volume = quote.get("regularMarketVolume") or quote.get("averageDailyVolume3Month")
            if not isinstance(price, (int, float)) or price <= 1:
                continue
            if not isinstance(volume, (int, float)) or volume < 250_000:
                continue
            found[sym] = {
                "symbol": sym,
                "sector": None,
                "source": query,
            }
    return found


LISTING_URLS = (
    "https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt",
    "https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt",
)
LISTING_SKIP = re.compile(
    r"warrant|right|unit|preferred|depositary|notes|debenture|trust|fund|etf|acquisition|"
    r"spac|% |due \d{4}", re.I,
)
LISTING_BATCH = 200


def discover_from_listings(known, limit=LISTING_BATCH):
    """The next batch of listed US common stocks that are not yet scanned.

    Reads the public Nasdaq Trader symbol directories and returns up to
    `limit` names the universe has never held. Each full run therefore widens
    the scan by one batch; names are picked in a stable hashed order so the
    batches are not simply alphabetical.
    """
    import hashlib

    candidates = {}
    for url in LISTING_URLS:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=30) as resp:
                text = resp.read().decode("utf-8", "ignore")
        except Exception as exc:  # pragma: no cover - network
            print(f"  listing {url} unavailable: {exc}", file=sys.stderr)
            continue
        lines = text.splitlines()
        if not lines:
            continue
        header = lines[0].split("|")
        col = {name: i for i, name in enumerate(header)}
        sym_col = col.get("Symbol", col.get("ACT Symbol", 0))
        for line in lines[1:]:
            parts = line.split("|")
            if len(parts) < len(header) or parts[0].startswith("File Creation"):
                continue
            sym = parts[sym_col].strip().upper()
            name = parts[col.get("Security Name", 1)].strip()
            if parts[col.get("ETF", -1)] != "N" or parts[col.get("Test Issue", -1)] != "N":
                continue
            if "Financial Status" in col and parts[col["Financial Status"]] not in ("N", ""):
                continue
            if not valid_symbol(sym) or sym in known or LISTING_SKIP.search(name):
                continue
            candidates[sym] = {"symbol": sym, "name": name.split(" - ")[0].replace(" Common Stock", "").strip(), "sector": None, "source": "listing"}
    ordered = sorted(candidates, key=lambda s: hashlib.sha1(s.encode()).hexdigest())
    return {sym: candidates[sym] for sym in ordered[:limit]}


try:
    from name_hints import hinted_name
except ImportError:  # pragma: no cover - direct import path
    from scripts.name_hints import hinted_name


def resolve_universe(discover=True, log=print):
    """Merge fallback seed, index membership, the saved registry and screeners."""
    universe = {}

    for sector, symbols in FALLBACK.items():
        for sym in symbols:
            if valid_symbol(sym):
                universe.setdefault(sym, {"symbol": sym, "sector": sector, "source": "seed"})

    live = load_index_membership()
    for sym, meta in live.items():
        existing = universe.get(sym)
        if existing:
            existing["sector"] = existing.get("sector") or meta.get("sector")
            existing["name"] = meta.get("name") or existing.get("name")
            existing["source"] = meta.get("source") or existing["source"]
        else:
            universe[sym] = meta
    log(f"  index membership: {len(live)} symbols")

    registry = load_registry()
    for sym, meta in registry.items():
        if sym in universe:
            universe[sym]["sector"] = universe[sym].get("sector") or meta.get("sector")
            universe[sym]["name"] = universe[sym].get("name") or meta.get("name")
            universe[sym]["discoveredAt"] = meta.get("discoveredAt")
        else:
            universe[sym] = meta
    log(f"  registry: {len(registry)} symbols")

    if discover:
        fresh = discover_from_screeners()
        added = 0
        for sym, meta in fresh.items():
            if sym not in universe:
                meta["discoveredAt"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                universe[sym] = meta
                added += 1
        log(f"  screener discovery: {len(fresh)} seen, {added} new")
        batch = discover_from_listings(set(universe))
        stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        for sym, meta in batch.items():
            meta["discoveredAt"] = stamp
            universe[sym] = meta
        log(f"  listing batch: {len(batch)} new names")

    # Only keep symbols that look like tradeable common stock tickers.
    universe = {sym: meta for sym, meta in universe.items() if valid_symbol(sym)}

    # Fill blank names from the curated hint list so cards never show a bare ticker.
    for sym, meta in universe.items():
        meta["name"] = hinted_name(sym, meta.get("name"))
    return universe


if __name__ == "__main__":
    resolved = resolve_universe()
    print(f"resolved universe: {len(resolved)} symbols")
