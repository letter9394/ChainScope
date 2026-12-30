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


@pytest.fixture(autouse=True)
def block_upstream_http(monkeypatch: pytest.MonkeyPatch) -> None:
    async def unexpected_request(self, request):
        pytest.fail(f"Unmocked market data request to {request.url.host}")

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", unexpected_request)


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
    monkeypatch.setattr(client, "_get_kraken_markets", unavailable)
    result = await client._get_crypto_markets()
    assert result[0].is_stale and not cached.is_stale
    assert cache.get(client._key("markets:usd:crypto")) is None
    cache.clear()
    with pytest.raises(MarketDataError):
        await client._get_crypto_markets()


@pytest.mark.anyio
@pytest.mark.parametrize("last_price", ["101.25", "NaN", "-1", None])
async def test_kraken_snapshot_supports_gold_and_never_invents_a_daily_change(
    monkeypatch: pytest.MonkeyPatch, last_price: str | None,
) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings())
    requests = []

    async def unavailable():
        raise MarketDataError("offline")

    async def gold():
        return MarketCoin(id="gold", name="Gold Spot", symbol="XAU", current_price=3000)

    async def response(request: httpx.Request) -> httpx.Response:
        requests.append(request.url.params["pair"])
        assert request.url.path == "/0/public/Ticker"
        return httpx.Response(200, json={"error": [], "result": {
            "SOLUSD": {"c": [last_price, "1"], "o": "90"},
            "XXBTZUSD": {"c": ["50000", "1"], "o": "47500"},
            "XETHZUSD": {"c": ["1600", "1"], "o": "1520"},
        }})

    monkeypatch.setattr(client, "_get_coingecko_markets", unavailable)
    monkeypatch.setattr(client, "_get_binance_markets", unavailable)
    monkeypatch.setattr(client, "_get_gold_market", gold)
    original = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: original(transport=httpx.MockTransport(response), **kw))
    if last_price == "101.25":
        result = await client.get_markets()
        assert [coin.symbol for coin in result] == ["BTC", "ETH", "SOL", "XAU"]
        assert [coin.current_price for coin in result] == [50000, 1600, 101.25, 3000]
        assert {(coin.quote_source, coin.quote_currency) for coin in result[:3]} == {("Kraken Spot", "USD")}
        assert all(coin.price_change_percentage_24h is None for coin in result)
        assert await client.get_markets() == result
    else:
        with pytest.raises(MarketDataError):
            await client.get_markets()
    assert requests == ["XBTUSD,ETHUSD,SOLUSD"]
    cache.clear()


@pytest.mark.anyio
@pytest.mark.parametrize("value", [None, "", "NaN", "inf", "bad"])
async def test_invalid_change_does_not_become_zero(monkeypatch: pytest.MonkeyPatch, value) -> None:
    client = CoinGeckoClient(Settings())

    async def tickers(*args, **kwargs):
        return [
            {"symbol": "BTCUSDT", "lastPrice": "65000", "priceChangePercent": value},
            {"symbol": "ETHUSDT", "lastPrice": "2300", "priceChangePercent": "0"},
            {"symbol": "SOLUSDT", "lastPrice": "110"},
        ], "https://api.binance.us"

    monkeypatch.setattr(client, "_get_binance", tickers)
    markets = await client._get_binance_markets()
    assert [coin.price_change_percentage_24h for coin in markets] == [None, 0, None]
    assert {(coin.quote_source, coin.quote_currency) for coin in markets} == {("Binance.US Spot", "USDT")}


@pytest.mark.anyio
async def test_public_quotes_attribute_market_and_gold_providers(monkeypatch: pytest.MonkeyPatch) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings())

    async def tickers(*args, **kwargs):
        return [
            {"id": coin_id, "name": coin_id, "symbol": symbol, "current_price": 100,
             "sparkline_in_7d": {"price": [90, 94, 100]}}
            for coin_id, symbol in (("bitcoin", "btc"), ("ethereum", "eth"), ("solana", "sol"))
        ]

    async def gold(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"price": 3750, "updatedAt": datetime.now(UTC).isoformat()})

    original = httpx.AsyncClient
    monkeypatch.setattr(client, "_get", tickers)
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: original(transport=httpx.MockTransport(gold), **kw))
    result = await client.get_markets()
    assert [coin.quote_currency for coin in result] == ["USD"] * 4
    assert [coin.quote_source for coin in result] == ["CoinGecko"] * 3 + ["Gold API"]
    assert all(c.sparkline_source == "CoinGecko" and c.sparkline_currency == "USD" for c in result[:3])
    cache.clear()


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

    async def kraken(asset_id, interval):
        assert failed
        raise MarketDataError("Kraken offline")

    monkeypatch.setattr(client, "_get_kraken", kraken)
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


def _kraken_rows(count: int, seconds: int) -> list[list[object]]:
    latest = int(datetime.now(UTC).timestamp()) // seconds * seconds
    return [
        [latest - (count - 1 - i) * seconds, str(100 + i), str(105 + i), str(99 + i),
         str(102.25 + i), str(101.75 + i), "2.5", 7]
        for i in range(count)
    ]


@pytest.mark.anyio
async def test_reuse_closed_kraken_candles_without_mixing_usd_and_usdt(monkeypatch: pytest.MonkeyPatch) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings())
    rows = _kraken_rows(721, 900)
    # Price of the unfinished bar must not influence either the trend or 24h change.
    rows[-1][2] = rows[-1][4] = "2000"

    async def kraken(endpoint, params):
        assert endpoint == "OHLC" and params == {"pair": "XBTUSD", "interval": 15}
        return {"XXBTZUSD": rows}

    monkeypatch.setattr(client, "_kraken_result", kraken)
    await client._get_kraken("bitcoin", "15m")
    quote = MarketCoin(id="bitcoin", name="Bitcoin", symbol="BTC", current_price=1010,
                       quote_source="Kraken Spot", quote_currency="USD")
    usdt = quote.model_copy(update={"quote_source": "Binance Spot", "quote_currency": "USDT"})
    stale = quote.model_copy(update={"is_stale": True})
    filled, different, cached = client._with_trends([quote, usdt, stale])
    assert filled.quote_currency == "USD" and filled.current_price == 1010
    assert filled.sparkline == [float(row[4]) for row in rows[-674:-1:4]]
    assert len(filled.sparkline) == 169
    assert filled.sparkline_source == "Kraken Spot" and filled.sparkline_currency == "USD"
    assert filled.price_change_percentage_24h == pytest.approx(
        (float(rows[-2][4]) / float(rows[-98][4]) - 1) * 100
    )
    assert filled.change_24h_as_of == datetime.fromtimestamp(rows[-1][0], UTC).isoformat()
    assert different.quote_currency == "USDT" and different.sparkline_currency == "USD"
    assert different.price_change_percentage_24h is None and different.change_24h_as_of is None
    assert cached.is_stale and not cached.sparkline and cached.price_change_percentage_24h is None
    assert not quote.sparkline and quote.price_change_percentage_24h is None
    cache.clear()


@pytest.mark.parametrize("problem", ["stale", "incomplete", "gap", "future"])
def test_inconsistent_kraken_trends_cannot_create_daily_changes(problem: str) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings())
    rows = _kraken_rows(721, 900)
    if problem == "stale":
        rows.pop()
    elif problem == "incomplete":
        rows = rows[-97:]
    elif problem == "future":
        for row in rows:
            row[0] += 900
    else:
        rows.pop(-40)
    client._remember_trend("bitcoin", rows)
    assert cache.get(client._key("trend:bitcoin")) is None


@pytest.mark.anyio
async def test_background_trends_do_not_delay_quotes_or_repeat_on_poll(monkeypatch: pytest.MonkeyPatch) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings())
    quote = MarketCoin(id="bitcoin", name="Bitcoin", symbol="BTC", current_price=1010,
                       quote_source="Kraken Spot", quote_currency="USD")
    calls = []
    started = asyncio.Event()
    finish = asyncio.Event()
    completed = asyncio.Event()

    async def crypto():
        return [quote]

    async def gold():
        return None

    async def slow_history(coin_ids):
        calls.append(coin_ids)
        started.set()
        await finish.wait()
        client._remember_trend("bitcoin", _kraken_rows(721, 900))
        completed.set()

    monkeypatch.setattr(client, "_get_crypto_markets", crypto)
    monkeypatch.setattr(client, "_get_gold_market", gold)
    monkeypatch.setattr(client, "_warm_trends", slow_history)
    assert await asyncio.wait_for(client.get_markets(), timeout=1) == [quote]
    await asyncio.wait_for(started.wait(), timeout=1)
    assert await asyncio.wait_for(client.get_markets(), timeout=1) == [quote]
    finish.set()
    await asyncio.wait_for(completed.wait(), timeout=1)
    result = await client.get_markets()
    assert len(result[0].sparkline) == 169
    assert calls == [["bitcoin"]]
    cache.clear()


@pytest.mark.anyio
@pytest.mark.parametrize("scenario", ["multiple_pairs", "wrong_pair", "api_error"])
async def test_kraken_ohlc_selects_the_requested_pair(
    monkeypatch: pytest.MonkeyPatch, scenario: str,
) -> None:
    cache.clear()
    rows = _kraken_rows(3, 900)
    wrong_rows = _kraken_rows(2, 900)
    wrong_rows[0][4] = "103.5"

    async def response(request: httpx.Request) -> httpx.Response:
        result = {"XETHZUSD": wrong_rows, "last": rows[-1][0]}
        if scenario != "wrong_pair":
            result["XXBTZUSD"] = rows
        errors = ["EQuery:Unknown asset pair"] if scenario == "api_error" else []
        return httpx.Response(200, json={"error": errors, "result": result})

    original = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: original(transport=httpx.MockTransport(response), **kw))
    client = CoinGeckoClient(Settings())
    if scenario == "multiple_pairs":
        assert await client._get_kraken("bitcoin", "15m") == rows
    else:
        with pytest.raises(MarketDataError):
            await client._get_kraken("bitcoin", "15m")


@pytest.mark.anyio
@pytest.mark.parametrize("asset,symbol", [
    ("bitcoin", "BTC"), ("ethereum", "ETH"), ("solana", "SOL"), ("gold", "PAXG"),
])
async def test_live_kraken_candles_precede_stale_cache_and_keep_usd_units(
    monkeypatch: pytest.MonkeyPatch, asset: str, symbol: str,
) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings(
        massive_api_key=None, candle_cache_seconds=0, gold_candle_cache_seconds=0,
    ))
    rows = _kraken_rows(721, 60)
    calls = []
    stage = "initial"

    async def binance(path, params):
        calls.append("binance")
        if stage == "initial":
            return [[1_700_000_000_000, 100, 105, 98, 103, 42],
                    [1_700_000_060_000, 103, 106, 101, 104, 51]], "test"
        if asset == "ethereum":
            return [[1_700_000_000_000, "bad", 105, 98, 103, 42]], "test"
        raise MarketDataError("Binance unavailable")

    async def kraken(asset_id, interval):
        calls.append("kraken")
        assert (asset_id, interval) == (asset, "1m")
        if stage == "offline":
            raise MarketDataError("Kraken unavailable")
        return rows

    monkeypatch.setattr(client, "_get_binance", binance)
    monkeypatch.setattr(client, "_get_kraken", kraken)
    first = await client.get_candles(asset, "1m", 2)
    assert first.provider == "Binance Spot" and calls == ["binance"]
    stage = "fallback"
    second = await client.get_candles(asset, "1m", 2)
    assert calls == ["binance", "binance", "kraken"]
    assert second.provider == "Kraken Spot" and not second.is_stale
    assert second.symbol == f"{symbol}USD"
    assert second.display_symbol == f"{symbol}/USD"
    assert second.is_proxy == (asset == "gold")
    if asset == "gold":
        assert "PAXG/USD" in (second.proxy_notice or "")
    assert [point.time for point in second.candles] == [row[0] for row in rows[-2:]]
    latest = second.candles[-1]
    assert (latest.open, latest.high, latest.low, latest.close) == tuple(map(float, rows[-1][1:5]))
    assert latest.volume == 2.5
    stage = "offline"
    backup = await client.get_candles(asset, "1m", 2)
    assert backup.is_stale and backup.provider == second.provider
    assert backup.updated_at == second.updated_at and backup.candles == second.candles
    cache.clear()


@pytest.mark.anyio
@pytest.mark.parametrize("days", [30, 365, 366])
async def test_kraken_history_uses_only_completed_daily_candles_and_quote_turnover(
    monkeypatch: pytest.MonkeyPatch, days: int,
) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings())
    rows = _kraken_rows(721, 86_400)
    calls = []

    async def unavailable(*args, **kwargs):
        raise MarketDataError("offline")

    async def kraken(asset_id, interval):
        calls.append((asset_id, interval))
        return rows

    monkeypatch.setattr(client, "_get", unavailable)
    monkeypatch.setattr(client, "_get_binance", unavailable)
    monkeypatch.setattr(client, "_get_kraken", kraken)
    monkeypatch.setattr(client, "_get_bitstamp_history", unavailable)
    if days > 365:
        with pytest.raises(MarketDataError):
            await client.get_history("bitcoin", days)
        assert calls == []
        return

    history = await client.get_history("bitcoin", days)
    assert calls == [("bitcoin", "1d")]
    assert history == [
        HistoryPoint(timestamp=row[0] * 1_000, price=float(row[4]), volume=float(row[5]) * float(row[6]))
        for row in rows[-days - 1:-1]
    ]
    cache.clear()


@pytest.mark.anyio
@pytest.mark.parametrize("issue", ["none", "gap", "short", "wrong_pair", "stale", "nan"])
async def test_multi_year_fallback_requires_complete_consistent_daily_bars(
    monkeypatch: pytest.MonkeyPatch, issue: str,
) -> None:
    cache.clear()
    client = CoinGeckoClient(Settings())
    day = 86_400
    today = int(datetime.now(UTC).timestamp()) // day * day
    sizes = []

    async def unavailable(*args, **kwargs):
        raise MarketDataError("unavailable")

    async def response(request: httpx.Request) -> httpx.Response:
        assert request.url.host == "www.bitstamp.net" and request.url.path.endswith("/solusd/")
        params = request.url.params
        size = int(params["limit"])
        if not sizes:
            assert params["exclude_current_candle"] == "true"
            end = today - (day if issue == "stale" else 0)
        else:
            end = int(params["end"]) + 1
        sizes.append(size)
        rows = [{"timestamp": str(end - i * day), "close": "100", "volume": "1.5"}
                for i in range(size, 0, -1)]
        if issue == "gap":
            rows[2]["timestamp"] = rows[1]["timestamp"]
        if issue == "short":
            rows.pop()
        if issue == "nan":
            rows[0]["volume"] = "NaN"
        pair = "BTC/USD" if issue == "wrong_pair" else "SOL/USD"
        return httpx.Response(200, json={"data": {"pair": pair, "ohlc": rows}})

    monkeypatch.setattr(client, "_get_binance_history", unavailable)
    original = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: original(transport=httpx.MockTransport(response), **kw))
    if issue == "none":
        history = await client.get_history("solana", 1095)
        assert len(history) == 1095
        assert history[0].timestamp == (today - 1095 * day) * 1000
        assert history[-1].volume == 150
        assert await client.get_history("solana", 1095) == history
        assert sizes == [1000, 95]
    else:
        with pytest.raises(MarketDataError):
            await client.get_history("solana", 1095)
        assert cache.get(client._key("history:solana:1095")) is None
    cache.clear()
