import asyncio
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from app.config import Settings
from app.models import HistoryPoint, MarketCoin
from app.services.cache import cache
from app.services.market import (
    CoinGeckoClient, MarketDataError, datetime_from_milliseconds, parse_binance_candles,
    parse_massive_candles,
)


@pytest.mark.anyio
async def test_market_snapshot_falls_back_when_coingecko_is_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings())
    fallback = [
        MarketCoin(id="bitcoin", symbol="BTC", name="Bitcoin", current_price=80_000),
        MarketCoin(id="ethereum", symbol="ETH", name="Ethereum", current_price=2_500),
        MarketCoin(id="solana", symbol="SOL", name="Solana", current_price=110),
    ]

    async def unavailable(path: str, params: dict[str, object]) -> object:
        raise MarketDataError("CoinGecko unavailable")

    async def binance_snapshot() -> list[MarketCoin]:
        return fallback

    async def no_gold() -> None:
        return None

    monkeypatch.setattr(client, "_get", unavailable)
    monkeypatch.setattr(client, "_get_binance_markets", binance_snapshot)
    monkeypatch.setattr(client, "_get_gold_market", no_gold)

    cache.set(client._key("markets:usd:last-good"), [fallback[0]], 3_600)
    result = await client.get_markets()

    assert [market.symbol for market in result] == ["BTC", "ETH", "SOL"]
    assert not any(market.is_stale for market in result)
    cache.clear()


@pytest.mark.anyio
async def test_emergency_snapshot_is_marked_stale_and_not_recached(monkeypatch: pytest.MonkeyPatch) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings())
    cached = MarketCoin(id="bitcoin", symbol="BTC", name="Bitcoin", current_price=80_000)
    cache.set(client._key("markets:usd:last-good"), [cached], 3_600)

    async def malformed(*args, **kwargs):
        return [{"id": "bitcoin", "current_price": "invalid"}]

    async def unavailable():
        raise MarketDataError("Binance unavailable")

    monkeypatch.setattr(client, "_get", malformed)
    monkeypatch.setattr(client, "_get_binance_markets", unavailable)
    result = await client._get_crypto_markets()
    assert result[0].is_stale and not cached.is_stale
    assert cache.get(client._key("markets:usd:crypto")) is None
    cache.clear()
    with pytest.raises(MarketDataError):
        await client._get_crypto_markets()


@pytest.mark.anyio
@pytest.mark.parametrize("value", [None, "", "NaN", "inf", "bad"])
async def test_invalid_change_does_not_become_zero(monkeypatch: pytest.MonkeyPatch, value) -> None:
    client = CoinGeckoClient(Settings())

    async def tickers(*args, **kwargs):
        return [
            {"symbol": "BTCUSDT", "lastPrice": "65000", "priceChangePercent": value},
            {"symbol": "ETHUSDT", "lastPrice": "2300", "priceChangePercent": "0"},
            {"symbol": "SOLUSDT", "lastPrice": "110"},
        ], "test"

    monkeypatch.setattr(client, "_get_binance", tickers)
    markets = await client._get_binance_markets()
    assert [coin.price_change_percentage_24h for coin in markets] == [None, 0, None]


def test_binance_timestamp_is_normalized_to_iso_utc() -> None:
    assert datetime_from_milliseconds(0) == "1970-01-01T00:00:00+00:00"
    assert datetime_from_milliseconds(None) is None


def test_binance_candles_are_normalized_for_the_chart() -> None:
    result = parse_binance_candles([
        [1_700_000_000_000, "100", "105", "98", "103", "42", 0, "0"],
        [1_700_000_060_000, "103", "106", "101", "104", "51", 0, "0"],
    ])

    assert len(result) == 2
    assert result[0].time == 1_700_000_000
    assert result[0].open == 100
    assert result[0].high == 105
    assert result[0].low == 98
    assert result[0].close == 103
    assert result[0].volume == 42


def test_massive_xau_candles_are_normalized_and_sorted() -> None:
    result = parse_massive_candles({"results": [
        {"t": 1_700_000_060_000, "o": 2_001, "h": 2_006, "l": 1_999, "c": 2_004},
        {"t": 1_700_000_000_000, "o": 2_000, "h": 2_005, "l": 1_998, "c": 2_003, "v": 12},
    ]})

    assert [candle.time for candle in result] == [1_700_000_000, 1_700_000_060]
    assert result[0].close == 2_003
    assert result[0].volume == 12
    assert result[1].volume == 0


@pytest.mark.anyio
async def test_gold_candles_use_exact_massive_xau_when_key_is_configured(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings(massive_api_key="test-key"))

    async def massive(path: str, params: dict[str, object]) -> object:
        assert "/v2/aggs/ticker/C:XAUUSD/range/15/minute/" in path
        expected_end = (datetime.now(UTC).date() - timedelta(days=2)).isoformat()
        expected_start = (
            datetime.now(UTC).date() - timedelta(days=2 + 730)
        ).isoformat()
        assert f"/{expected_start}/" in path
        assert path.endswith(f"/{expected_end}")
        assert params["limit"] == 300
        assert params["apiKey"] == "test-key"
        return {"results": [
            {"t": 1_700_000_000_000, "o": 2_000, "h": 2_005, "l": 1_998, "c": 2_003},
            {"t": 1_700_000_900_000, "o": 2_003, "h": 2_008, "l": 2_001, "c": 2_006},
        ]}

    monkeypatch.setattr(client, "_get_massive", massive)
    result = await client.get_candles("gold", "15m", 2)

    assert result.symbol == "C:XAUUSD"
    assert result.display_symbol == "XAU/USD"
    assert result.provider == "Massive Forex"
    assert result.is_proxy is False
    assert len(result.candles) == 2


@pytest.mark.anyio
async def test_gold_candles_fall_back_to_labeled_paxg_when_massive_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings(massive_api_key="test-key"))

    async def unavailable(interval: str, limit: int) -> object:
        raise MarketDataError("Massive unavailable")

    async def binance(path: str, params: dict[str, object]) -> tuple[object, str]:
        assert params["symbol"] == "PAXGUSDT"
        return ([
            [1_700_000_000_000, "2000", "2005", "1998", "2003", "12"],
            [1_700_000_060_000, "2003", "2008", "2001", "2006", "15"],
        ], "https://api.binance.com")

    monkeypatch.setattr(client, "_get_massive_gold_candles", unavailable)
    monkeypatch.setattr(client, "_get_binance", binance)
    result = await client.get_candles("gold", "1m", 2)

    assert result.display_symbol == "PAXG/USDT"
    assert result.is_proxy is True
    assert result.proxy_notice is not None
    assert "Massive unavailable" in result.proxy_notice


@pytest.mark.anyio
async def test_gold_proxy_source_uses_binance_without_calling_massive(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings(massive_api_key="test-key"))

    async def unexpected_massive(interval: str, limit: int) -> object:
        raise AssertionError("proxy mode must not call Massive")

    async def binance(path: str, params: dict[str, object]) -> tuple[object, str]:
        return ([
            [1_700_000_000_000, "2000", "2005", "1998", "2003", "12"],
            [1_700_000_060_000, "2003", "2008", "2001", "2006", "15"],
        ], "https://api.binance.com")

    monkeypatch.setattr(client, "_get_massive_gold_candles", unexpected_massive)
    monkeypatch.setattr(client, "_get_binance", binance)
    result = await client.get_candles("gold", "1m", 2, source="proxy")

    assert result.display_symbol == "PAXG/USDT"
    assert result.provider == "Binance Spot"
    assert result.is_proxy is True


@pytest.mark.anyio
async def test_full_gold_chart_rejects_sparse_massive_history(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings(massive_api_key="test-key"))

    async def sparse_massive(path: str, params: dict[str, object]) -> object:
        return {"resultsCount": 6, "results": [
            {
                "t": 1_700_000_000_000 + index * 3_600_000,
                "o": 2_000 + index,
                "h": 2_005 + index,
                "l": 1_998 + index,
                "c": 2_003 + index,
            }
            for index in range(6)
        ]}

    monkeypatch.setattr(client, "_get_massive", sparse_massive)

    with pytest.raises(MarketDataError, match="at least 60"):
        await client._get_massive_gold_candles("1h", 300)


def test_binance_endpoint_fallbacks_are_ordered_and_deduplicated() -> None:
    settings = Settings(
        binance_market_url="https://primary.example/",
        binance_market_fallback_urls=(
            "https://primary.example,https://secondary.example,https://api.binance.us"
        ),
    )

    assert CoinGeckoClient(settings)._binance_base_urls() == [
        "https://primary.example",
        "https://secondary.example",
        "https://api.binance.us",
    ]


@pytest.mark.anyio
@pytest.mark.parametrize("invalid_data", [None, {"prices": [[1, "bad"], [2, 200]]}, {"total_volumes": [[]]}])
async def test_history_falls_back_to_binance_when_coingecko_is_unavailable(
    monkeypatch: pytest.MonkeyPatch, invalid_data,
) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings())
    fallback = [
        HistoryPoint(timestamp=1, price=100, volume=1_000),
        HistoryPoint(timestamp=2, price=102, volume=1_200),
    ]

    async def unavailable(path: str, params: dict[str, object]) -> object:
        if invalid_data is not None:
            return invalid_data
        raise MarketDataError("CoinGecko unavailable")

    async def binance_history(coin_id: str, days: int) -> list[HistoryPoint]:
        assert coin_id == "bitcoin"
        assert days == 30
        return fallback

    monkeypatch.setattr(client, "_get", unavailable)
    monkeypatch.setattr(client, "_get_binance_history", binance_history)

    assert await client.get_history("bitcoin", 30) == fallback


@pytest.mark.anyio
async def test_binance_history_paginates_multi_year_daily_candles(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings())
    calls: list[dict[str, object]] = []
    day_ms = 86_400_000

    def row(day: int) -> list[object]:
        return [day * day_ms, "0", "0", "0", str(100 + day), "0", "0", str(1_000 + day)]

    async def binance(path: str, params: dict[str, object]) -> tuple[object, str]:
        calls.append(dict(params))
        if len(calls) == 1:
            return [row(day) for day in range(200, 1_200)], "https://binance.example"
        return [row(day) for day in range(200)], "https://binance.example"

    monkeypatch.setattr(client, "_get_binance", binance)

    history = await client._get_binance_history("bitcoin", 1_200)

    assert len(history) == 1_200
    assert [point.timestamp for point in history] == sorted(point.timestamp for point in history)
    assert calls[0]["limit"] == 1_000
    assert calls[1]["limit"] == 200
    assert calls[1]["endTime"] == 200 * day_ms - 1


@pytest.mark.anyio
@pytest.mark.parametrize("asset_id", ["bitcoin", "gold"])
async def test_backup_candles_keep_original_timestamp_and_expose_staleness(
    monkeypatch: pytest.MonkeyPatch, asset_id: str,
) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings(
        massive_api_key="test-key", candle_cache_seconds=0, gold_candle_cache_seconds=0,
    ))
    failed = False

    async def binance(*args, **kwargs):
        if failed:
            raise MarketDataError("offline")
        return [[1_700_000_000_000, 100, 105, 98, 103, 42],
                [1_700_000_060_000, 103, 106, 101, 104, 51]], "test"

    async def massive(*args, **kwargs):
        if failed:
            raise MarketDataError("offline")
        return {"results": [
            {"t": 1_700_000_000_000, "o": 100, "h": 105, "l": 98, "c": 103},
            {"t": 1_700_000_060_000, "o": 103, "h": 106, "l": 101, "c": 104},
        ]}

    monkeypatch.setattr(client, "_get_binance", binance)
    monkeypatch.setattr(client, "_get_massive", massive)
    original = await client.get_candles(asset_id, "1m", 2)
    failed = True
    backup = await client.get_candles(asset_id, "1m", 2)
    assert backup.is_stale and not original.is_stale
    assert backup.updated_at == original.updated_at
    assert backup.candles == original.candles
    failed = False
    assert not (await client.get_candles(asset_id, "1m", 2)).is_stale
    cache.clear()


@pytest.mark.anyio
async def test_binance_prefers_the_recent_working_endpoint_only_for_the_same_config(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache.clear()
    settings = Settings(
        binance_market_url="https://first.example",
        binance_market_fallback_urls="https://second.example",
    )
    calls: list[str] = []
    clients: list[httpx.AsyncClient] = []

    async def get(self, url, **kwargs):
        calls.append(httpx.URL(url).host)
        clients.append(self)
        status = 503 if calls[-1] == "first.example" else 200
        return httpx.Response(status, request=httpx.Request("GET", url), json=[[1]])

    monkeypatch.setattr(httpx.AsyncClient, "get", get)
    await CoinGeckoClient(settings)._get_binance("/api/v3/klines", {})
    assert calls == ["first.example", "second.example"]
    assert clients[0] is clients[1]
    await CoinGeckoClient(settings)._get_binance("/api/v3/klines", {})
    assert calls == ["first.example", "second.example", "second.example"]
    other = settings.model_copy(update={"binance_market_url": "https://other.example"})
    await CoinGeckoClient(other)._get_binance("/api/v3/klines", {})
    assert calls[-1] == "other.example"
    cache.clear()


@pytest.mark.anyio
async def test_slow_binance_host_leaves_time_for_fallback_and_rate_limits_stop_retries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings(
        binance_market_url="https://first.example",
        binance_market_fallback_urls="https://last.example",
        request_timeout_seconds=0.3,
    ))
    calls: list[str] = []

    async def response(request: httpx.Request):
        calls.append(request.url.host)
        if len(calls) == 1:
            await asyncio.Event().wait()
        status = 200 if len(calls) == 2 else 429
        return httpx.Response(status, json=[[1]])

    real_client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: real_client(transport=httpx.MockTransport(response), **kw))
    _, host = await asyncio.wait_for(client._get_binance("/api/v3/klines", {}), timeout=1)
    assert host == "https://last.example"
    with pytest.raises(MarketDataError):
        await client._get_binance("/api/v3/klines", {})
    assert calls == ["first.example", "last.example", "last.example"]
    cache.clear()


@pytest.mark.anyio
async def test_parallel_markets_share_inflight_reads_and_partial_failures(monkeypatch: pytest.MonkeyPatch) -> None:
    cache.clear()
    settings = Settings(request_timeout_seconds=0.2)
    gold_started = asyncio.Event()
    btc = MarketCoin(id="bitcoin", symbol="BTC", name="Bitcoin", current_price=80_000)
    xau = MarketCoin(id="gold", symbol="XAU", name="Gold Spot", current_price=3_000)
    calls = []

    async def crypto(self):
        calls.append("crypto")
        await gold_started.wait()
        return [btc]

    async def gold(self):
        calls.append("gold")
        gold_started.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(CoinGeckoClient, "_get_crypto_markets", crypto)
    monkeypatch.setattr(CoinGeckoClient, "_get_gold_market", gold)
    requests = [CoinGeckoClient(settings).get_markets() for _ in range(8)]
    assert await asyncio.wait_for(asyncio.gather(*requests), timeout=1) == [[btc]] * 8
    assert sorted(calls) == ["crypto", "gold"]

    async def failed(self):
        raise MarketDataError("unavailable")

    async def gold_only(self):
        return xau

    monkeypatch.setattr(CoinGeckoClient, "_get_crypto_markets", failed)
    monkeypatch.setattr(CoinGeckoClient, "_get_gold_market", gold_only)
    with pytest.raises(MarketDataError):
        await CoinGeckoClient(settings).get_markets()


@pytest.mark.anyio
async def test_candle_fetch_survives_one_cancelled_reader_and_separates_other_configs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache.clear()
    settings = Settings()
    started = asyncio.Event()
    release = asyncio.Event()
    calls = []

    async def fetch(self, path, params):
        calls.append(params["interval"])
        started.set()
        await release.wait()
        return [[1_700_000_000_000, 100, 105, 98, 103, 42],
                [1_700_000_060_000, 103, 106, 101, 104, 51]], "test"

    monkeypatch.setattr(CoinGeckoClient, "_get_binance", fetch)
    first = asyncio.create_task(CoinGeckoClient(settings).get_candles("bitcoin", "1m", 2))
    await asyncio.wait_for(started.wait(), timeout=1)
    other = asyncio.create_task(CoinGeckoClient(settings).get_candles("bitcoin", "1m", 2))
    await asyncio.sleep(0)
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    release.set()
    assert (await other).candles[-1].close == 104
    assert calls == ["1m"]
    custom = settings.model_copy(update={"binance_market_url": "https://alternative.example"})
    await CoinGeckoClient(custom).get_candles("bitcoin", "1m", 2)
    await CoinGeckoClient(settings).get_candles("bitcoin", "5m", 2)
    assert calls == ["1m", "1m", "5m"]
    cache.clear()
