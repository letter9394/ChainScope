"""On-demand, single-source USD snapshots for the public heatmap and rankings."""

import asyncio
import math
from datetime import UTC, datetime, timedelta
from typing import Any, NamedTuple

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app.config import Settings, get_settings
from app.services.cache import cache, shared_read


router = APIRouter()
_LORE_URL = "https://api.coinlore.net/api/v2/ticker/"
_MIN_ASSETS = 15
_FRESH_SECONDS = 120
_MAX_AGE = timedelta(minutes=15)
_BACKUP_SECONDS = 3600


class _Coin(NamedTuple):
    symbol: str
    name: str
    sector: str
    lore_id: str


# Providers can assign a ticker to multiple assets. Match a stable ID AND the symbol.
_COINS = {
    "bitcoin": _Coin("BTC", "Bitcoin", "主流", "90"),
    "ethereum": _Coin("ETH", "Ethereum", "主流", "80"),
    "solana": _Coin("SOL", "Solana", "公链", "48543"),
    "binancecoin": _Coin("BNB", "BNB", "主流", "2710"),
    "ripple": _Coin("XRP", "XRP", "主流", "58"),
    "bitcoin-cash": _Coin("BCH", "Bitcoin Cash", "主流", "2321"),
    "litecoin": _Coin("LTC", "Litecoin", "主流", "1"),
    "cardano": _Coin("ADA", "Cardano", "公链", "257"),
    "avalanche-2": _Coin("AVAX", "Avalanche", "公链", "44883"),
    "polkadot": _Coin("DOT", "Polkadot", "公链", "45219"),
    "sui": _Coin("SUI", "Sui", "公链", "93845"),
    "near": _Coin("NEAR", "NEAR Protocol", "公链", "48563"),
    "tron": _Coin("TRX", "TRON", "公链", "2713"),
    "chainlink": _Coin("LINK", "Chainlink", "DeFi", "2751"),
    "uniswap": _Coin("UNI", "Uniswap", "DeFi", "47305"),
    "aave": _Coin("AAVE", "Aave", "DeFi", "46018"),
    "hyperliquid": _Coin("HYPE", "Hyperliquid", "DeFi", "148109"),
    "ondo-finance": _Coin("ONDO", "Ondo", "DeFi", "121611"),
    "bittensor": _Coin("TAO", "Bittensor", "AI", "121619"),
    "render-token": _Coin("RENDER", "Render", "AI", "135601"),
    "fetch-ai": _Coin("FET", "Artificial Superintelligence Alliance", "AI", "33718"),
    "dogecoin": _Coin("DOGE", "Dogecoin", "Meme", "2"),
    "shiba-inu": _Coin("SHIB", "Shiba Inu", "Meme", "45088"),
    "pepe": _Coin("PEPE", "Pepe", "Meme", "93841"),
}


class OverviewAsset(BaseModel, allow_inf_nan=False):
    id: str
    symbol: str
    name: str
    sector: str
    current_price: float
    market_cap: float | None
    total_volume: float | None
    change_1h: float | None
    change_24h: float | None
    change_7d: float | None
    sparkline: list[float]


class MarketOverview(BaseModel):
    provider: str
    updated_at: datetime
    is_stale: bool
    assets: list[OverviewAsset]


def _number(value: Any, minimum: float = 0) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return number if math.isfinite(number) and number >= minimum else None


def _sparkline(data: Any) -> list[float]:
    points = data.get("price") if isinstance(data, dict) else None
    if not isinstance(points, list) or len(points) < 2:
        return []
    values = []
    for point in points[-168:]:
        price = _number(point)
        if not price:
            return []  # Never bridge a gap with a fabricated point.
        values.append(price)
    return values


def _timestamp(raw: Any, now: datetime) -> datetime | None:
    if not isinstance(raw, str):
        return None
    try:
        dt = datetime.fromisoformat(raw)
        if dt.tzinfo is not None and now - _MAX_AGE <= dt <= now + timedelta(minutes=1):
            return dt.astimezone(UTC)
    except (ValueError, OverflowError):
        pass
    return None


def _parse(payload: Any, provider: str) -> MarketOverview:
    lore = provider == "CoinLore"
    rows = payload["data"] if lore else payload
    synced_at = payload["meta"]["synced_at"] if lore else None
    if not isinstance(rows, list):
        raise ValueError("Expected a list of market quotes")
    by_id = {str(row.get("id")): row for row in rows if isinstance(row, dict)}
    now = datetime.now(UTC)
    times = []
    assets = []
    for coin_id, coin in _COINS.items():
        row = by_id.get(coin.lore_id if lore else coin_id)
        if not row or str(row.get("symbol")).upper() != coin.symbol:
            continue
        timestamp = _timestamp(synced_at if lore else row.get("last_updated"), now)
        price = _number(row.get("price_usd" if lore else "current_price"))
        if not timestamp or not price:
            continue
        times.append(timestamp)
        assets.append(OverviewAsset(
            id=coin_id, symbol=coin.symbol, name=coin.name, sector=coin.sector, current_price=price,
            market_cap=_number(row.get("market_cap_usd" if lore else "market_cap")),
            total_volume=_number(row.get("volume_24h_usd" if lore else "total_volume")),
            change_1h=_number(row.get("percent_change_1h" if lore else "price_change_percentage_1h_in_currency"), -100),
            change_24h=_number(row.get("percent_change_24h" if lore else "price_change_percentage_24h_in_currency",
                                       None if lore else row.get("price_change_percentage_24h")), -100),
            change_7d=_number(row.get("percent_change_7d" if lore else "price_change_percentage_7d_in_currency"), -100),
            sparkline=[] if lore else _sparkline(row.get("sparkline_in_7d")),
        ))
    if sum(asset.change_24h is not None for asset in assets) < _MIN_ASSETS:
        raise ValueError("Insufficient 24-hour coverage")
    return MarketOverview(provider=provider, updated_at=min(times), is_stale=False, assets=assets)


async def _refresh(settings: Settings, key: str) -> MarketOverview | None:
    timeout = min(4.0, settings.request_timeout_seconds)
    gecko = settings.coingecko_base_url.rstrip("/") + "/coins/markets"
    headers = {"x-cg-demo-api-key": settings.coingecko_demo_api_key} if settings.coingecko_demo_api_key else {}
    sources = (
        ("CoinGecko", gecko, {
            "vs_currency": "usd", "ids": ",".join(_COINS), "sparkline": "true",
            "price_change_percentage": "1h,24h,7d",
        }, headers),
        ("CoinLore", _LORE_URL, {"id": ",".join(coin.lore_id for coin in _COINS.values())}, {}),
    )
    async with httpx.AsyncClient(timeout=timeout, headers={"User-Agent": "ChainScope/1.0"}) as client:
        for provider, url, params, auth in sources:
            cooldown = f"{key}:wait:{provider}"
            if cache.get(cooldown):
                continue
            try:
                async with asyncio.timeout(timeout):
                    response = await client.get(url, params=params, headers=auth)
                    if response.status_code == 429:
                        retry = response.headers.get("Retry-After", "")
                        delay = int(retry) if retry.isascii() and retry.isdigit() and len(retry) <= 9 else 120
                        cache.set(cooldown, True, max(60, delay))
                    response.raise_for_status()
                    current = _parse(response.json(), provider)
            except (TimeoutError, httpx.HTTPError, ValueError, TypeError, KeyError, OverflowError):
                continue
            cache.set(key, current, _FRESH_SECONDS)
            cache.set(key + ":last", current, _BACKUP_SECONDS)
            return current
    cache.set(key + ":offline", True, 20)
    return None


@router.get("/api/overview", response_model=MarketOverview, tags=["market"])
async def get_overview(settings: Settings = Depends(get_settings)) -> MarketOverview:
    namespace = hash((settings.coingecko_base_url, settings.coingecko_demo_api_key, settings.request_timeout_seconds))
    key = f"overview:{namespace}"
    current = cache.get(key)
    if current is not None and datetime.now(UTC) - current.updated_at <= _MAX_AGE:
        return current
    if not cache.get(key + ":offline"):
        result = await shared_read(key, lambda: _refresh(settings, key))
        if result is not None:
            return result
    previous = cache.get(key + ":last")
    if previous is not None and (datetime.now(UTC) - previous.updated_at).total_seconds() <= _BACKUP_SECONDS:
        return previous.model_copy(update={"is_stale": True})
    raise HTTPException(status_code=503, detail="市场概览暂时无法更新，请稍后重试", headers={"Retry-After": "20"})
