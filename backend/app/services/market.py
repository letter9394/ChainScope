import asyncio
import math
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx

from app.config import Settings
from app.models import CandlePoint, CandleSeries, HistoryPoint, MarketCoin
from app.services.cache import cache, shared_read


SUPPORTED_COINS: dict[str, str] = {
    "bitcoin": "BTC",
    "ethereum": "ETH",
    "solana": "SOL",
}
SUPPORTED_ASSETS: dict[str, str] = {**SUPPORTED_COINS, "gold": "XAU"}
BINANCE_SYMBOLS: dict[str, str] = {
    "BTCUSDT": "bitcoin",
    "ETHUSDT": "ethereum",
    "SOLUSDT": "solana",
}
COIN_BINANCE_SYMBOLS: dict[str, str] = {
    coin_id: symbol for symbol, coin_id in BINANCE_SYMBOLS.items()
}
CANDLE_BINANCE_SYMBOLS: dict[str, str] = {
    **COIN_BINANCE_SYMBOLS,
    "gold": "PAXGUSDT",
}
CANDLE_INTERVALS = frozenset({"1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w"})
KRAKEN_PAIRS = {
    "bitcoin": ("XBTUSD", "XXBTZUSD"),
    "ethereum": ("ETHUSD", "XETHZUSD"),
    "solana": ("SOLUSD", "SOLUSD"),
    "gold": ("PAXGUSD", "PAXGUSD"),
}
KRAKEN_MINUTES = {
    "1m": 1, "5m": 5, "15m": 15, "30m": 30,
    "1h": 60, "4h": 240, "1d": 1440, "1w": 10080,
}
MASSIVE_INTERVALS: dict[str, tuple[int, str, int]] = {
    "1m": (1, "minute", 3),
    "5m": (5, "minute", 7),
    "15m": (15, "minute", 14),
    "30m": (30, "minute", 21),
    "1h": (1, "hour", 45),
    "4h": (4, "hour", 180),
    "1d": (1, "day", 730),
    "1w": (1, "week", 730),
}
MASSIVE_BASIC_HISTORY_DAYS = 730
FALLBACK_COIN_METADATA: dict[str, tuple[str, str]] = {
    "bitcoin": ("Bitcoin", "https://assets.coingecko.com/coins/images/1/large/bitcoin.png"),
    "ethereum": ("Ethereum", "https://assets.coingecko.com/coins/images/279/large/ethereum.png"),
    "solana": ("Solana", "https://assets.coingecko.com/coins/images/4128/large/solana.png"),
}
_trend_jobs: set[asyncio.Task[None]] = set()


@dataclass(frozen=True)
class _KrakenTrend:
    as_of: int
    change_24h: float | None
    hourly: list[float]


class MarketDataError(RuntimeError):
    """Raised when the upstream market provider is unavailable or invalid."""


def _daily_change(value: Any) -> float | None:
    """Missing or malformed changes must not masquerade as a flat market."""
    if isinstance(value, bool):
        return None
    try:
        change = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return change if math.isfinite(change) and change >= -100 else None


class CoinGeckoClient:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        # Runtime-local namespace, keeping provider keys out of plain-text cache names.
        self._namespace = hash((
            settings.coingecko_base_url, settings.coingecko_demo_api_key,
            tuple(self._binance_base_urls()), settings.gold_api_url,
            settings.massive_api_url, settings.massive_api_key, settings.massive_data_delay_days,
            settings.request_timeout_seconds, settings.market_cache_seconds, settings.gold_cache_seconds,
            settings.candle_cache_seconds, settings.gold_candle_cache_seconds, settings.history_cache_seconds,
        ))

    def _key(self, name: str) -> str:
        return f"public:{self._namespace}:{name}"

    def _headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json", "User-Agent": "ChainScope/0.1"}
        if self.settings.coingecko_demo_api_key:
            headers["x-cg-demo-api-key"] = self.settings.coingecko_demo_api_key
        return headers

    def _binance_base_urls(self) -> list[str]:
        candidates = [
            self.settings.binance_market_url,
            *self.settings.binance_market_fallback_urls.split(","),
        ]
        return list(dict.fromkeys(url.strip().rstrip("/") for url in candidates if url.strip()))

    async def _get_binance(self, path: str, params: dict[str, Any]) -> tuple[Any, str]:
        last_error: Exception | None = None
        cooldown = self._key("binance:cooldown")
        if cache.get(cooldown):
            raise MarketDataError("Binance market data is rate limited")
        urls = self._binance_base_urls()
        preference = self._key("binance:preferred")
        preferred = cache.get(preference)
        if preferred in urls:
            urls.remove(preferred)
            urls.insert(0, preferred)

        # Reserve two shares for the last fallback and the last known working host.
        # Fast failures leave the remaining budget available to subsequent hosts.
        weights = [2 if url == preferred or i == len(urls) - 1 else 1 for i, url in enumerate(urls)]
        loop = asyncio.get_running_loop()
        budget = min(9.0, self.settings.request_timeout_seconds)
        deadline = loop.time() + budget
        async with httpx.AsyncClient(
            timeout=budget,
            headers={"Accept": "application/json", "User-Agent": "ChainScope/0.6"},
        ) as client:
            for index, base_url in enumerate(urls):
                remaining = deadline - loop.time()
                if remaining <= 0:
                    break
                timeout = remaining * weights[index] / sum(weights[index:])
                try:
                    async with asyncio.timeout(timeout):
                        response = await client.get(f"{base_url}/{path.lstrip('/')}", params=params)
                        response.raise_for_status()
                        payload = response.json()
                        if not isinstance(payload, list):
                            raise ValueError("Invalid market response")
                    if payload and base_url != preferred:
                        cache.set(preference, base_url, 120)
                    return payload, base_url
                except (TimeoutError, httpx.HTTPError, ValueError) as exc:
                    last_error = exc
                    if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code in {418, 429}:
                        retry = exc.response.headers.get("Retry-After", "")
                        cache.set(cooldown, True, int(retry) if retry.isdigit() and len(retry) < 10 else 120)
                        break
        raise MarketDataError("Binance market endpoints are temporarily unavailable") from last_error

    async def _kraken_result(self, endpoint: str, params: dict[str, Any]) -> dict[str, Any]:
        cooldown = self._key("kraken:cooldown")
        if cache.get(cooldown):
            raise MarketDataError("Kraken market data is rate limited")
        try:
            timeout = min(4.0, self.settings.request_timeout_seconds)
            async with asyncio.timeout(timeout), httpx.AsyncClient(timeout=timeout) as client:
                response = await client.get(f"https://api.kraken.com/0/public/{endpoint}", params=params)
                if response.status_code == 429:
                    cache.set(cooldown, True, 120)
                response.raise_for_status()
                payload = response.json()
            if not isinstance(payload, dict) or payload.get("error"):
                if "rate limit" in str(payload).lower():
                    cache.set(cooldown, True, 120)
                raise ValueError("Kraken feed error")
            if not isinstance(payload.get("result"), dict):
                raise ValueError("Invalid Kraken response")
            return payload["result"]
        except (httpx.HTTPError, TimeoutError, ValueError) as exc:
            raise MarketDataError("Kraken market data is temporarily unavailable") from exc

    async def _get_kraken(self, asset_id: str, interval: str) -> list[list[Any]]:
        # Different quote currency and timestamp units. Never splice these bars into a USDT series.
        pair, result_key = KRAKEN_PAIRS[asset_id]
        key = self._key(f"kraken:{pair}:{interval}")
        cached = cache.get(key)
        if cached is not None:
            return cached

        async def fetch() -> list[list[Any]]:
            result = await self._kraken_result("OHLC", {"pair": pair, "interval": KRAKEN_MINUTES[interval]})
            try:
                rows = result[result_key]
                if not isinstance(rows, list) or len(rows) < 2:
                    raise ValueError("Insufficient candles")
                previous = 0
                for row in rows:
                    if not isinstance(row, list) or len(row) < 8:
                        raise ValueError("Invalid candle")
                    timestamp = int(row[0])
                    op, high, low, close, vwap, volume = map(float, row[1:7])
                    if (timestamp <= previous or not all(math.isfinite(v) for v in (op, high, low, close, vwap, volume))
                            or not 0 < low <= min(op, close) <= max(op, close) <= high
                            or volume < 0 or vwap < 0 or not math.isfinite(volume * vwap)):
                        raise ValueError("Invalid price, time or volume")
                    previous = timestamp
            except (httpx.HTTPError, TimeoutError, KeyError, TypeError, ValueError, OverflowError) as exc:
                raise MarketDataError("Kraken market data is temporarily unavailable") from exc
            # The public endpoint returns a complete window even for a two-bar refresh.
            cache.set(key, rows, 10)
            if interval == "15m" and asset_id in SUPPORTED_COINS:
                self._remember_trend(asset_id, rows)
            return rows

        return await shared_read(key, fetch)

    def _remember_trend(self, coin_id: str, rows: list[list[Any]]) -> None:
        # Only use closed, consecutive candles. The last entry is still trading:
        # its open timestamp is the close time of the previous candle.
        step = 900
        as_of = int(rows[-1][0])
        now = int(datetime.now(UTC).timestamp())
        if as_of != now // step * step or len(rows) < 98:
            return
        closed = rows[-674:-1]
        if any(int(bar[0]) != as_of - index * step for index, bar in enumerate(reversed(closed), 1)):
            return
        change = _daily_change((float(closed[-1][4]) / float(closed[-97][4]) - 1) * 100)
        # 169 hourly closes span seven whole days, including both endpoints.
        hourly = [float(row[4]) for row in closed[::4]] if len(closed) == 673 else []
        cache.set(self._key(f"trend:{coin_id}"), _KrakenTrend(as_of, change, hourly), as_of + step - now)

    async def _warm_trends(self, coin_ids: list[str]) -> None:
        for coin_id in coin_ids:
            # Give chart requests priority. One sequential pass, sharing any
            # already in-flight or recently fetched 15m OHLC with the chart.
            await asyncio.sleep(1.1)
            if cache.get(self._key("kraken:cooldown")):
                return
            if cache.get(self._key(f"trend:{coin_id}")) is not None:
                continue
            try:
                await self._get_kraken(coin_id, "15m")
            except MarketDataError:
                continue

    def _with_trends(self, markets: list[MarketCoin]) -> list[MarketCoin]:
        result = []
        missing = []
        for market in markets:
            if market.is_stale or market.sparkline or not market.quote_source or market.id not in SUPPORTED_COINS:
                result.append(market)
                continue
            trend = cache.get(self._key(f"trend:{market.id}"))
            if trend is None:
                missing.append(market.id)
                result.append(market)
                continue
            update: dict[str, Any] = {}
            if trend.hourly:
                update.update(sparkline=trend.hourly, sparkline_source="Kraken Spot", sparkline_currency="USD")
            # Never use a Kraken/USD movement to trigger a USDT price alert.
            if (market.quote_source == "Kraken Spot" and market.quote_currency == "USD"
                    and market.price_change_percentage_24h is None and trend.change_24h is not None):
                update.update(
                    price_change_percentage_24h=trend.change_24h,
                    change_24h_as_of=datetime.fromtimestamp(trend.as_of, UTC).isoformat(),
                )
            result.append(market.model_copy(update=update))
        throttle = self._key("trend:scheduled")
        if missing and not cache.get(throttle) and not cache.get(self._key("kraken:cooldown")):
            cache.set(throttle, True, 120)
            task = asyncio.create_task(self._warm_trends(missing))
            _trend_jobs.add(task)
            task.add_done_callback(_trend_jobs.discard)
        return result

    async def _get_massive(self, path: str, params: dict[str, Any]) -> Any:
        try:
            async with httpx.AsyncClient(
                base_url=self.settings.massive_api_url.rstrip("/"),
                timeout=self.settings.request_timeout_seconds,
                headers={"Accept": "application/json", "User-Agent": "ChainScope/0.8"},
            ) as client:
                response = await client.get(path, params=params)
                response.raise_for_status()
                return response.json()
        except httpx.HTTPStatusError as exc:
            status = exc.response.status_code
            try:
                error_payload = exc.response.json()
                provider_message = str(
                    error_payload.get("message") or error_payload.get("error") or "request rejected"
                )
            except (TypeError, ValueError):
                provider_message = "request rejected"
            safe_message = provider_message
            if self.settings.massive_api_key:
                safe_message = safe_message.replace(self.settings.massive_api_key, "[redacted]")
            safe_message = safe_message[:160]
            raise MarketDataError(f"Massive HTTP {status}: {safe_message}") from exc
        except (httpx.RequestError, ValueError) as exc:
            raise MarketDataError("Massive connection or response error") from exc

    async def _get(self, path: str, params: dict[str, Any]) -> Any:
        last_error: Exception | None = None
        for attempt in range(3):
            try:
                async with httpx.AsyncClient(
                    base_url=self.settings.coingecko_base_url,
                    timeout=self.settings.request_timeout_seconds,
                    headers=self._headers(),
                ) as client:
                    response = await client.get(path, params=params)
                    response.raise_for_status()
                    return response.json()
            except (httpx.HTTPError, ValueError) as exc:
                last_error = exc
                if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code < 500:
                    break
                if attempt < 2:
                    await asyncio.sleep(0.35 * (2**attempt))
        raise MarketDataError("Market data provider is temporarily unavailable") from last_error

    async def get_markets(self) -> list[MarketCoin]:
        return await shared_read(self._key("markets:usd"), self._load_markets)

    async def _load_markets(self) -> list[MarketCoin]:
        crypto_markets, gold_market = await asyncio.gather(
            self._get_crypto_markets(),
            asyncio.wait_for(self._get_gold_market(), timeout=min(2.5, self.settings.request_timeout_seconds)),
            return_exceptions=True,
        )
        if isinstance(gold_market, (TimeoutError, MarketDataError)):
            gold_market = None
        if isinstance(gold_market, BaseException):
            raise gold_market
        # Do not replace the crypto watchlist with a gold-only snapshot on failure.
        if isinstance(crypto_markets, TimeoutError):
            raise MarketDataError("Market snapshot timed out") from crypto_markets
        if isinstance(crypto_markets, BaseException):
            raise crypto_markets
        return [*self._with_trends(crypto_markets), *([gold_market] if gold_market is not None else [])]

    async def _get_crypto_markets(self) -> list[MarketCoin]:
        cache_key = self._key("markets:usd:crypto")
        cached = cache.get(cache_key)
        if cached is not None:
            return cached

        for provider in (self._get_coingecko_markets, self._get_binance_markets, self._get_kraken_markets):
            try:
                markets = await provider()
                break
            except (TimeoutError, MarketDataError, KeyError, IndexError, TypeError, ValueError, OverflowError):
                continue
        else:
            last_good = cache.get(self._key("markets:usd:last-good"))
            if last_good is None:
                raise MarketDataError("Market data providers are temporarily unavailable")
            # Never extend the lifetime of an emergency snapshot or mutate cached objects.
            return [market.model_copy(update={"is_stale": True}) for market in last_good]
        cache.set(cache_key, markets, self.settings.market_cache_seconds)
        cache.set(self._key("markets:usd:last-good"), markets, 3_600)
        return markets

    async def _get_coingecko_markets(self) -> list[MarketCoin]:
        payload = await asyncio.wait_for(
            self._get(
                "/coins/markets",
                {
                    "vs_currency": "usd",
                    "ids": ",".join(SUPPORTED_COINS),
                    "order": "market_cap_desc",
                    "sparkline": "true",
                    "price_change_percentage": "24h,7d",
                },
            ),
            timeout=min(3.0, self.settings.request_timeout_seconds),
        )
        if not isinstance(payload, list):
            raise MarketDataError("Unexpected CoinGecko market response")

        markets = [
            MarketCoin(
                id=item["id"],
                symbol=str(item["symbol"]).upper(),
                name=item["name"],
                image=item.get("image"),
                current_price=float(item["current_price"]),
                quote_source="CoinGecko", quote_currency="USD",
                market_cap=item.get("market_cap"),
                total_volume=item.get("total_volume"),
                price_change_percentage_24h=_daily_change(item.get("price_change_percentage_24h")),
                price_change_percentage_7d=item.get("price_change_percentage_7d_in_currency"),
                last_updated=item.get("last_updated"),
                sparkline=item["sparkline_in_7d"].get("price", [])
                if isinstance(item.get("sparkline_in_7d"), dict) else [],
                sparkline_source="CoinGecko" if item.get("sparkline_in_7d") else None,
                sparkline_currency="USD" if item.get("sparkline_in_7d") else None,
            )
            for item in payload
            if isinstance(item, dict) and item.get("id") in SUPPORTED_COINS and item.get("current_price") is not None
        ]
        if len(markets) != len(SUPPORTED_COINS) or {market.id for market in markets} != SUPPORTED_COINS.keys():
            raise MarketDataError("Incomplete CoinGecko market response")
        return markets

    async def _get_binance_markets(self) -> list[MarketCoin]:
        try:
            payload, base_url = await self._get_binance(
                "/api/v3/ticker/24hr",
                {"symbols": '["BTCUSDT","ETHUSDT","SOLUSDT"]'},
            )
        except MarketDataError as exc:
            raise MarketDataError("Market data providers are temporarily unavailable") from exc

        if not isinstance(payload, list):
            raise MarketDataError("Fallback market provider returned an unexpected response")

        try:
            markets: list[MarketCoin] = []
            for item in payload:
                if not isinstance(item, dict):
                    continue
                coin_id = BINANCE_SYMBOLS.get(str(item.get("symbol")))
                if coin_id is None:
                    continue
                name, image = FALLBACK_COIN_METADATA[coin_id]
                markets.append(
                    MarketCoin(
                        id=coin_id,
                        symbol=SUPPORTED_COINS[coin_id],
                        name=name,
                        image=image,
                        current_price=float(item["lastPrice"]),
                        quote_source="Binance.US Spot" if "binance.us" in base_url else "Binance Spot",
                        quote_currency="USDT",
                        total_volume=item.get("quoteVolume"),
                        price_change_percentage_24h=_daily_change(item.get("priceChangePercent")),
                        last_updated=datetime_from_milliseconds(item.get("closeTime")),
                    )
                )
        except (KeyError, TypeError, ValueError, OverflowError, OSError) as exc:
            raise MarketDataError("Fallback market provider returned invalid data") from exc
        if len(markets) != len(SUPPORTED_COINS) or {market.id for market in markets} != SUPPORTED_COINS.keys():
            raise MarketDataError("Fallback market provider returned incomplete data")

        order = {coin_id: index for index, coin_id in enumerate(SUPPORTED_COINS)}
        markets.sort(key=lambda market: order[market.id])
        return markets

    async def _get_kraken_markets(self) -> list[MarketCoin]:
        pairs = ",".join(KRAKEN_PAIRS[coin_id][0] for coin_id in SUPPORTED_COINS)
        # Anchor the snapshot before the request so newer live ticks still take precedence.
        requested = datetime.now(UTC).isoformat()
        result = await self._kraken_result("Ticker", {"pair": pairs})
        markets = []
        for coin_id, symbol in SUPPORTED_COINS.items():
            ticker = result[KRAKEN_PAIRS[coin_id][1]]
            if not isinstance(ticker, dict) or not isinstance(ticker.get("c"), list) or not ticker["c"]:
                raise MarketDataError("Invalid Kraken quote")
            name, image = FALLBACK_COIN_METADATA[coin_id]
            # Kraken's opening price is midnight UTC, not the start of a rolling 24h period.
            markets.append(MarketCoin(
                id=coin_id, symbol=symbol, name=name, image=image,
                current_price=float(ticker["c"][0]), last_updated=requested,
                quote_source="Kraken Spot", quote_currency="USD",
            ))
        return markets

    async def _get_gold_market(self) -> MarketCoin | None:
        cache_key = self._key("markets:usd:gold")
        cached = cache.get(cache_key)
        if cached is not None:
            return cached
        try:
            async with httpx.AsyncClient(
                timeout=self.settings.request_timeout_seconds,
                headers={"Accept": "application/json", "User-Agent": "ChainScope/0.2"},
            ) as client:
                response = await client.get(self.settings.gold_api_url)
                response.raise_for_status()
                payload = response.json()
            price = float(payload["price"])
            if price <= 0:
                return None
            market = MarketCoin(
                id="gold",
                symbol="XAU",
                name="Gold Spot",
                current_price=price,
                quote_source="Gold API", quote_currency="USD",
                last_updated=payload.get("updatedAt"),
            )
            cache.set(cache_key, market, self.settings.gold_cache_seconds)
            return market
        except (httpx.HTTPError, KeyError, TypeError, ValueError, OverflowError):
            # Gold is an additional feed; crypto quotes should stay available if it is down.
            return None

    async def get_history(self, coin_id: str, days: int) -> list[HistoryPoint]:
        if coin_id not in SUPPORTED_COINS:
            raise ValueError(f"Unsupported coin: {coin_id}")

        cache_key = self._key(f"history:{coin_id}:{days}")
        cached = cache.get(cache_key)
        if cached is not None:
            return cached

        return await shared_read(cache_key, lambda: self._load_history(coin_id, days, cache_key))

    async def _load_history(self, coin_id: str, days: int, cache_key: str) -> list[HistoryPoint]:
        # CoinGecko's anonymous historical endpoint is intentionally limited on
        # longer ranges. Binance daily candles are paginated below, so multi-year
        # backtests do not silently collapse to a one-year sample.
        if days > 365:
            try:
                return await self._get_binance_history(coin_id, days)
            except MarketDataError:
                history = await self._get_bitstamp_history(coin_id, days)
                cache.set(cache_key, history, self.settings.history_cache_seconds)
                return history

        try:
            payload = await asyncio.wait_for(
                self._get(
                    f"/coins/{coin_id}/market_chart",
                    {"vs_currency": "usd", "days": days, "interval": "daily"},
                ),
                timeout=min(3.0, self.settings.request_timeout_seconds),
            )
            prices = payload.get("prices", []) if isinstance(payload, dict) else []
            volumes = payload.get("total_volumes", []) if isinstance(payload, dict) else []
            volume_by_timestamp = {int(item[0]): float(item[1]) for item in volumes}
            history = [
                HistoryPoint(
                    timestamp=int(item[0]),
                    price=float(item[1]),
                    volume=volume_by_timestamp.get(int(item[0])),
                )
                for item in prices
                if isinstance(item, list) and len(item) >= 2
            ]
        except (TimeoutError, MarketDataError, IndexError, KeyError, TypeError, ValueError, OverflowError):
            history = []
        if len(history) < 2:
            try:
                return await self._get_binance_history(coin_id, days)
            except MarketDataError:
                rows = await self._get_kraken(coin_id, "1d")
                # Exclude today's unfinished session from the daily volume comparison.
                if len(rows) < days + 1:
                    raise MarketDataError("Insufficient completed daily candles")
                history = [
                    HistoryPoint(timestamp=int(row[0]) * 1000, price=float(row[4]),
                                 volume=float(row[5]) * float(row[6]))
                    for row in rows[-days - 1:-1]
                ]

        cache.set(cache_key, history, self.settings.history_cache_seconds)
        return history

    async def _get_bitstamp_history(self, coin_id: str, days: int) -> list[HistoryPoint]:
        """Load complete USD daily bars for multi-year backtests, without mixing venues."""
        symbol = SUPPORTED_COINS[coin_id]
        url = f"https://www.bitstamp.net/api/v2/ohlc/{symbol.lower()}usd/"
        day = 86_400
        today = int(datetime.now(UTC).timestamp()) // day * day
        history: list[HistoryPoint] = []
        try:
            async with asyncio.timeout(15), httpx.AsyncClient(timeout=self.settings.request_timeout_seconds) as client:
                while len(history) < days:
                    size = min(1_000, days - len(history))
                    params = {"step": day, "limit": size}
                    if history:
                        params["end"] = history[0].timestamp // 1000 - 1
                    else:
                        params["exclude_current_candle"] = "true"
                    response = await client.get(url, params=params)
                    response.raise_for_status()
                    data = response.json()["data"]
                    rows = data["ohlc"]
                    if data["pair"] != f"{symbol}/USD" or not isinstance(rows, list) or len(rows) != size:
                        raise ValueError("Incomplete daily data or unexpected pair")
                    batch = []
                    for row in rows:
                        timestamp = int(row["timestamp"])
                        close, volume = float(row["close"]), float(row["volume"])
                        if timestamp % day or close <= 0 or volume < 0 or not math.isfinite(close * volume):
                            raise ValueError("Invalid daily data")
                        # Bitstamp gives base units. Approximate USD turnover at the daily close.
                        batch.append(HistoryPoint(timestamp=timestamp * 1000, price=close, volume=volume * close))
                    history = batch + history
            if history[-1].timestamp != (today - day) * 1000 or any(
                b.timestamp - a.timestamp != day * 1000 for a, b in zip(history, history[1:])
            ):
                raise ValueError("Outdated or discontinuous backtest history")
        except (httpx.HTTPError, TimeoutError, KeyError, TypeError, ValueError, OverflowError) as exc:
            raise MarketDataError("Complete long-term historical data is temporarily unavailable") from exc
        return history

    async def _get_binance_history(self, coin_id: str, days: int) -> list[HistoryPoint]:
        symbol = COIN_BINANCE_SYMBOLS[coin_id]
        rows: list[list[object]] = []
        remaining = days
        end_time: int | None = None
        try:
            while remaining > 0:
                batch_size = min(1_000, remaining)
                params: dict[str, str | int] = {
                    "symbol": symbol,
                    "interval": "1d",
                    "limit": batch_size,
                }
                if end_time is not None:
                    params["endTime"] = end_time
                payload, _ = await self._get_binance("/api/v3/klines", params)
                if not isinstance(payload, list) or not payload:
                    break
                batch = [row for row in payload if isinstance(row, list) and row]
                if not batch:
                    break
                rows.extend(batch)
                earliest_timestamp = min(int(row[0]) for row in batch)
                end_time = earliest_timestamp - 1
                remaining -= len(batch)
                if len(batch) < batch_size:
                    break
        except (MarketDataError, TypeError, ValueError, OverflowError) as exc:
            raise MarketDataError("Historical market data providers are temporarily unavailable") from exc

        try:
            history_by_timestamp = {
                int(row[0]): HistoryPoint(
                    timestamp=int(row[0]),
                    price=float(row[4]),
                    volume=float(row[7]),
                )
                for row in rows
                if len(row) >= 8
            }
            history = [
                history_by_timestamp[timestamp]
                for timestamp in sorted(history_by_timestamp)
            ][-days:]
        except (TypeError, ValueError, OverflowError) as exc:
            raise MarketDataError("Fallback history provider returned invalid data") from exc
        if len(history) < 2:
            raise MarketDataError("Fallback history provider returned incomplete data")

        cache.set(self._key(f"history:{coin_id}:{days}"), history, self.settings.history_cache_seconds)
        return history

    async def get_candles(
        self,
        asset_id: str,
        interval: str,
        limit: int,
        source: str = "auto",
    ) -> CandleSeries:
        if asset_id not in CANDLE_BINANCE_SYMBOLS:
            raise ValueError(f"Unsupported asset: {asset_id}")
        if interval not in CANDLE_INTERVALS:
            raise ValueError(f"Unsupported candle interval: {interval}")
        if source not in {"auto", "exact", "proxy"}:
            raise ValueError(f"Unsupported candle source: {source}")

        resolved_source = source if asset_id == "gold" else "auto"
        cache_key = self._key(f"candles:{asset_id}:{interval}:{limit}:{resolved_source}")
        cached = cache.get(cache_key)
        if cached is not None:
            return cached

        return await shared_read(
            cache_key, lambda: self._load_candles(asset_id, interval, limit, resolved_source, cache_key)
        )

    async def _load_candles(
        self, asset_id: str, interval: str, limit: int, source: str, cache_key: str,
    ) -> CandleSeries:
        massive_failure_reason: str | None = None
        if asset_id == "gold" and source != "proxy" and self.settings.massive_api_key:
            try:
                series = await self._get_massive_gold_candles(interval, limit)
                cache.set(cache_key, series, self.settings.gold_candle_cache_seconds)
                cache.set(f"{cache_key}:massive-last-good", series, 3_600)
                return series
            except MarketDataError as exc:
                massive_failure_reason = str(exc)
                last_exact = cache.get(f"{cache_key}:massive-last-good")
                if last_exact is not None:
                    return last_exact.model_copy(update={"is_stale": True})

        symbol = CANDLE_BINANCE_SYMBOLS[asset_id]
        try:
            payload, binance_base_url = await self._get_binance(
                "/api/v3/klines",
                {"symbol": symbol, "interval": interval, "limit": limit},
            )
            candles = parse_binance_candles(payload)
            if len(candles) < 2:
                raise ValueError("Incomplete candle response")
            provider = "Binance.US Spot" if "binance.us" in binance_base_url else "Binance Spot"
            display_symbol = symbol.replace("USDT", "/USDT")
        except (MarketDataError, TypeError, ValueError, OverflowError):
            try:
                rows = await self._get_kraken(asset_id, interval)
                candles = [
                    CandlePoint(time=int(row[0]), open=float(row[1]), high=float(row[2]),
                                low=float(row[3]), close=float(row[4]), volume=float(row[6]))
                    for row in rows[-limit:]
                ]
                base_symbol = "PAXG" if asset_id == "gold" else SUPPORTED_COINS[asset_id]
                symbol, display_symbol = f"{base_symbol}USD", f"{base_symbol}/USD"
                provider = "Kraken Spot"
            except (MarketDataError, IndexError, TypeError, ValueError, OverflowError) as exc:
                last_good = cache.get(f"{cache_key}:last-good")
                if last_good is not None:
                    return last_good.model_copy(update={"is_stale": True})
                raise MarketDataError("K 线数据源暂时不可用") from exc

        is_proxy = asset_id == "gold"
        series = CandleSeries(
            asset_id=asset_id,
            symbol=symbol,
            display_symbol=display_symbol,
            interval=interval,
            provider=provider,
            is_proxy=is_proxy,
            proxy_notice=(
                (
                    f"Massive XAU/USD 暂不可用（{massive_failure_reason}），已自动降级为 "
                    f"{display_symbol} 黄金代币行情；它不等同于现货 XAU/USD。"
                )
                if massive_failure_reason else
                f"当前 K 线使用 {display_symbol} 黄金代币行情作为 XAU 走势代理，不等同于现货 XAU/USD。"
                if is_proxy else None
            ),
            updated_at=datetime.now(UTC).isoformat(),
            candles=candles,
        )
        cache_seconds = (
            self.settings.gold_candle_cache_seconds
            if asset_id == "gold" and source != "proxy"
            else self.settings.candle_cache_seconds
        )
        cache.set(cache_key, series, cache_seconds)
        cache.set(f"{cache_key}:last-good", series, 3_600)
        return series

    async def _get_massive_gold_candles(self, interval: str, limit: int) -> CandleSeries:
        api_key = self.settings.massive_api_key
        if not api_key:
            raise MarketDataError("Massive API key is not configured")

        multiplier, timespan, lookback_days = MASSIVE_INTERVALS[interval]
        # Massive Basic exposes minute aggregates only after the trading day is
        # finalized. Keep a two-day safety gap so the free tier never requests
        # a current-day range (which returns HTTP 403). Paid real-time plans can
        # set MASSIVE_DATA_DELAY_DAYS=0.
        delay_days = max(0, self.settings.massive_data_delay_days)
        end_date = datetime.now(UTC).date() - timedelta(days=delay_days)
        # The free Currencies Basic plan includes two years of history. Query
        # the full eligible window and let sort=desc + limit select the newest
        # bars. This also avoids a false fallback when a thin market has no
        # aggregate updates inside the interval-specific short lookback.
        history_days = max(lookback_days, MASSIVE_BASIC_HISTORY_DAYS)
        start_date = end_date - timedelta(days=history_days)
        path = (
            f"/v2/aggs/ticker/C:XAUUSD/range/{multiplier}/{timespan}/"
            f"{start_date.isoformat()}/{end_date.isoformat()}"
        )
        # Massive's limit applies to the underlying base aggregates. A 15-minute
        # request therefore needs 15 base minute rows for each displayed bar.
        provider_limit = min(50_000, max(300, limit * multiplier))
        try:
            payload = await self._get_massive(
                path,
                {
                    "adjusted": "true",
                    "sort": "desc",
                    "limit": provider_limit,
                    "apiKey": api_key,
                },
            )
            if not isinstance(payload, dict):
                raise MarketDataError("Massive returned a non-object response")
            if not isinstance(payload.get("results"), list):
                provider_status = str(payload.get("status") or "UNKNOWN")[:60]
                provider_message = str(
                    payload.get("message") or payload.get("error") or "results field is missing"
                )
                if api_key:
                    provider_message = provider_message.replace(api_key, "[redacted]")
                raise MarketDataError(
                    f"Massive payload {provider_status}: {provider_message[:160]}"
                )
            candles = parse_massive_candles(payload)
            # A successful HTTP response can still contain only a handful of
            # points for an unsupported or thin aggregate window. Incremental
            # requests legitimately ask for two points, while a full chart
            # needs enough history for its indicators and visible range.
            minimum_candles = min(limit, 60)
            if len(candles) < minimum_candles:
                results_count = payload.get("resultsCount", len(candles))
                raise MarketDataError(
                    f"Massive returned only {results_count} XAU/USD candle(s); "
                    f"at least {minimum_candles} are required"
                )
            candles = candles[-limit:]
        except MarketDataError:
            raise
        except (TypeError, ValueError) as exc:
            raise MarketDataError("Massive XAU/USD candles are temporarily unavailable") from exc

        return CandleSeries(
            asset_id="gold",
            symbol="C:XAUUSD",
            display_symbol="XAU/USD",
            interval=interval,
            provider="Massive Forex",
            is_proxy=False,
            proxy_notice=(
                f"现货 XAU/USD 聚合报价；当前按 Massive 免费方案延迟 {delay_days} 天读取，"
                "不等同于交易所实时成交价。"
            ),
            updated_at=datetime.now(UTC).isoformat(),
            candles=candles,
        )


def datetime_from_milliseconds(value: Any) -> str | None:
    if not isinstance(value, (int, float)):
        return None
    return datetime.fromtimestamp(value / 1_000, tz=UTC).isoformat()


def parse_binance_candles(payload: Any) -> list[CandlePoint]:
    if not isinstance(payload, list):
        raise ValueError("Unexpected candle response")
    candles: list[CandlePoint] = []
    for row in payload:
        if not isinstance(row, list) or len(row) < 6:
            continue
        open_price = float(row[1])
        high_price = float(row[2])
        low_price = float(row[3])
        close_price = float(row[4])
        volume = float(row[5])
        if min(open_price, high_price, low_price, close_price) <= 0 or volume < 0:
            continue
        candles.append(CandlePoint(
            time=int(row[0]) // 1_000,
            open=open_price,
            high=high_price,
            low=low_price,
            close=close_price,
            volume=volume,
        ))
    return candles


def parse_massive_candles(payload: Any) -> list[CandlePoint]:
    if not isinstance(payload, dict) or not isinstance(payload.get("results"), list):
        raise ValueError("Unexpected Massive candle response")
    candles: list[CandlePoint] = []
    for row in payload["results"]:
        if not isinstance(row, dict):
            continue
        try:
            open_price = float(row["o"])
            high_price = float(row["h"])
            low_price = float(row["l"])
            close_price = float(row["c"])
            volume = float(row.get("v") or 0)
            timestamp = int(row["t"]) // 1_000
        except (KeyError, TypeError, ValueError):
            continue
        if min(open_price, high_price, low_price, close_price) <= 0 or volume < 0:
            continue
        candles.append(CandlePoint(
            time=timestamp,
            open=open_price,
            high=high_price,
            low=low_price,
            close=close_price,
            volume=volume,
        ))
    candles.sort(key=lambda candle: candle.time)
    return candles
