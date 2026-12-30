import asyncio
from datetime import UTC, datetime, timedelta

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.config import Settings, get_settings
from app.services import overview
from app.services.cache import cache


@pytest.fixture(autouse=True)
def clean_cache():
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def settings():
    return Settings(coingecko_base_url="https://primary.example/api/v3/", coingecko_demo_api_key="test-only")


def mock_sources(monkeypatch, handler):
    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(handler), **kw))


def gecko_quotes():
    updated = datetime.now(UTC).isoformat()
    return [
        {"id": coin_id, "symbol": coin.symbol.lower(), "current_price": 100, "market_cap": 2000,
         "total_volume": 0, "price_change_percentage_1h_in_currency": 1,
         "price_change_percentage_24h": -2.3, "price_change_percentage_7d_in_currency": 0,
         "sparkline_in_7d": {"price": [98, 97, 100]}, "last_updated": updated}
        for coin_id, coin in overview._COINS.items()
    ]


def lore_quotes():
    return {
        "meta": {"synced_at": datetime.now(UTC).isoformat()},
        "data": [
            {"id": coin.lore_id, "symbol": coin.symbol, "price_usd": "11.25",
             "market_cap_usd": "21000250.131", "volume_24h_usd": "4123.5",
             "percent_change_1h": "-1.5", "percent_change_24h": "2.5", "percent_change_7d": "5"}
            for coin in reversed(list(overview._COINS.values()))
        ],
    }


def test_public_route_batches_quotes_and_reuses_cache(monkeypatch, settings):
    requests = []

    def handler(request):
        requests.append(request)
        assert request.url.path == "/api/v3/coins/markets"
        assert set(request.url.params["ids"].split(",")) == overview._COINS.keys()
        assert request.url.params["price_change_percentage"] == "1h,24h,7d"
        assert request.headers["x-cg-demo-api-key"] == "test-only"
        return httpx.Response(200, json=gecko_quotes())

    mock_sources(monkeypatch, handler)
    app = FastAPI()
    app.include_router(overview.router)
    app.dependency_overrides[get_settings] = lambda: settings
    with TestClient(app) as client:
        response = client.get("/api/overview")
        assert response.status_code == 200
        data = response.json()
        assert client.get("/api/overview").json() == data
    assert len(requests) == 1
    assert data["provider"] == "CoinGecko" and not data["is_stale"]
    assert datetime.fromisoformat(data["updated_at"]).tzinfo is not None
    assets = data["assets"]
    assert len({coin["id"] for coin in assets}) == 3
    assert {coin["sector"] for coin in assets} == {"主流", "公链"}
    assert assets[0] == {
        "id": "bitcoin", "symbol": "BTC", "name": "Bitcoin", "sector": "主流", "current_price": 100,
        "market_cap": 2000, "total_volume": 0, "change_1h": 1, "change_24h": -2.3,
        "change_7d": 0, "sparkline": [98, 97, 100],
    }


@pytest.mark.anyio
@pytest.mark.parametrize("error", ["timeout", "rate", "invalid", "too_few", "old"])
async def test_backup_matches_by_provider_id_and_does_not_receive_gecko_key(monkeypatch, settings, error):
    hosts = []

    def handler(request):
        hosts.append(request.url.host)
        if request.url.host == "primary.example":
            if error == "timeout":
                raise httpx.ReadTimeout("slow")
            if error == "rate":
                return httpx.Response(429, headers={"Retry-After": "300"})
            if error == "invalid":
                return httpx.Response(200, text="not json")
            rows = gecko_quotes()
            if error == "too_few":
                rows = rows[:1]
            else:
                for row in rows:
                    row["last_updated"] = "2000-01-01T00:00:00Z"
            return httpx.Response(200, json=rows)
        assert "x-cg-demo-api-key" not in request.headers
        assert set(request.url.params["id"].split(",")) == {c.lore_id for c in overview._COINS.values()}
        return httpx.Response(200, json=lore_quotes())

    mock_sources(monkeypatch, handler)
    result = await overview.get_overview(settings)
    assert hosts == ["primary.example", "api.coinlore.net"]
    assert result.provider == "CoinLore" and not result.is_stale
    assert len(result.assets) == 3
    assert [asset.id for asset in result.assets[:3]] == ["bitcoin", "ethereum", "solana"]
    btc = result.assets[0]
    assert (btc.current_price, btc.total_volume, btc.market_cap) == (11.25, 4123.5, 21000250.131)
    assert (btc.change_1h, btc.change_24h, btc.change_7d, btc.sparkline) == (-1.5, 2.5, 5, [])


def test_invalid_optional_data_never_becomes_a_zero_or_a_fabricated_trend():
    rows = gecko_quotes()
    rows[0].update(market_cap="NaN", total_volume=-5, price_change_percentage_24h=-100.5,
                   price_change_percentage_1h_in_currency=True, price_change_percentage_7d_in_currency="inf",
                   sparkline_in_7d={"price": [100, None, 105]})
    rows[1]["symbol"] = "BTC"
    rows.append(rows[-1])
    with pytest.raises(ValueError):
        overview._parse(rows, "CoinGecko")
    rows[1]["symbol"] = "eth"
    rows.append({**rows[1], "symbol": "DOGE", "id": "dogecoin"})
    assets = overview._parse(rows, "CoinGecko").assets
    assert [a.symbol for a in assets] == ["BTC", "ETH", "SOL"]
    btc = assets[0]
    assert btc.market_cap is None and btc.total_volume is None and btc.sparkline == []
    assert btc.change_1h is None and btc.change_24h is None and btc.change_7d is None


@pytest.mark.anyio
async def test_concurrent_visitors_share_a_single_upstream_fetch(monkeypatch, settings):
    requests = []

    async def handler(request):
        requests.append(request)
        await asyncio.sleep(0)
        return httpx.Response(200, json=gecko_quotes())

    mock_sources(monkeypatch, handler)
    results = await asyncio.gather(*(overview.get_overview(settings) for _ in range(12)))
    assert len(requests) == 1
    assert all(value == results[0] for value in results)


@pytest.mark.anyio
async def test_outage_preserves_original_timestamp_then_returns_503_without_data(monkeypatch, settings):
    requests = []

    def handler(request):
        requests.append(request)
        if len(requests) == 1:
            return httpx.Response(200, json=gecko_quotes())
        return httpx.Response(503)

    mock_sources(monkeypatch, handler)
    monkeypatch.setattr(overview, "_FRESH_SECONDS", 0)
    original = await overview.get_overview(settings)
    for _ in range(2):
        stale = await overview.get_overview(settings)
        assert stale.is_stale and not original.is_stale
        assert stale.updated_at == original.updated_at and stale.assets == original.assets
    assert len(requests) == 3
    cache.clear()
    for _ in range(2):
        with pytest.raises(HTTPException) as error:
            await overview.get_overview(settings)
        assert error.value.status_code == 503
    assert len(requests) == 5


@pytest.mark.parametrize("field", ["current_price", "last_updated"])
def test_invalid_quote_is_excluded_from_coverage(field):
    rows = gecko_quotes()
    rows[2][field] = 0 if field == "current_price" else (datetime.now(UTC) + timedelta(days=1)).isoformat()
    assert [a.symbol for a in overview._parse(rows, "CoinGecko").assets] == ["BTC", "ETH"]
