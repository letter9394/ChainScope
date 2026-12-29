import asyncio

import httpx
import pytest

import app.services.news as news_service
from app.config import Settings
from app.services.news import RawNews, analyze_with_rules, parse_rss, translate_news


def article(title: str, description: str = "") -> RawNews:
    return RawNews(
        title=title,
        url="https://example.com/story",
        description=description,
        published_at="2026-09-20T00:00:00+00:00",
        image_url=None,
    )


def test_positive_news_rule() -> None:
    result = analyze_with_rules(article("Bitcoin gains as adoption rises"))
    assert result.sentiment == "positive"
    assert "BTC" in result.related_symbols


def test_negative_news_rule() -> None:
    result = analyze_with_rules(article("Ethereum falls after major hack warning"))
    assert result.sentiment == "negative"
    assert "ETH" in result.related_symbols


def test_neutral_news_rule() -> None:
    result = analyze_with_rules(article("Solana developers meet for annual conference"))
    assert result.sentiment == "neutral"
    assert "SOL" in result.related_symbols


def test_gold_news_rule() -> None:
    result = analyze_with_rules(article("Gold bullion holds steady as XAU demand rises"))
    assert "XAU" in result.related_symbols


def test_summary_is_bounded() -> None:
    result = analyze_with_rules(article("Bitcoin update", "x" * 300))
    assert len(result.summary) <= 180


def test_rss_parser_extracts_items() -> None:
    xml = """<?xml version="1.0"?><rss><channel><item>
    <title>Bitcoin market update</title><link>https://example.com/a</link>
    <description><![CDATA[<p>Market details.</p>]]></description>
    <pubDate>Sun, 20 Sep 2026 00:00:00 +0000</pubDate>
    </item></channel></rss>"""
    result = parse_rss(xml)
    assert len(result) == 1
    assert result[0].description == "Market details."


@pytest.mark.anyio
@pytest.mark.parametrize("primary", [503, "invalid xml", "<rss><channel/></rss>"])
async def test_news_falls_back_once_and_attributes_source(
    monkeypatch: pytest.MonkeyPatch, primary: int | str,
) -> None:
    hosts: list[str] = []
    settings = Settings(news_rss_url="https://news.example/feed", ai_api_key=None)

    async def handler(request: httpx.Request) -> httpx.Response:
        hosts.append(request.url.host)
        await asyncio.sleep(0)
        if request.url.host == "news.example":
            return httpx.Response(primary) if isinstance(primary, int) else httpx.Response(200, text=primary)
        return httpx.Response(200, text="""<rss><channel>
        <item><title>Bitcoin update</title><link>https://decrypt.co/a</link></item>
        <item><title>Ethereum update</title><link>https://decrypt.co/b</link></item>
        <item><title>Bitcoin story</title><link>javascript:alert(1)</link></item>
        </channel></rss>""")

    news_service.cache.clear()
    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(handler), **kw))
    btc, eth = await asyncio.gather(
        news_service.get_news(settings, "bitcoin"), news_service.get_news(settings, "ethereum"),
    )
    assert [(item.source, item.url) for item in btc.articles] == [("Decrypt", "https://decrypt.co/a")]
    assert [item.url for item in eth.articles] == ["https://decrypt.co/b"]
    assert len((await news_service.get_news(settings)).articles) == 2
    assert hosts == ["news.example", "decrypt.co"]
    news_service.cache.clear()


@pytest.mark.anyio
async def test_news_can_retry_after_all_sources_fail(monkeypatch: pytest.MonkeyPatch) -> None:
    settings = Settings(news_rss_url="https://news.example/rss", ai_api_key=None)
    recovered = False

    def handler(request: httpx.Request) -> httpx.Response:
        if not recovered:
            raise httpx.ReadTimeout("unavailable")
        return httpx.Response(200, text="""<rss><channel>
            <item><title>Market update</title><link>https://news.example/story</link></item>
        </channel></rss>""")

    news_service.cache.clear()
    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(handler), **kw))
    with pytest.raises(RuntimeError, match="temporarily unavailable"):
        await news_service.get_news(settings)
    recovered = True
    articles = (await news_service.get_news(settings)).articles
    assert articles[0].source == "news.example"
    news_service.cache.clear()


@pytest.mark.anyio
async def test_news_translation_returns_bilingual_content(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[str] = []

    async def fake_translate(text: str, settings: Settings) -> str:
        calls.append(text)
        return f"译文：{text}"

    monkeypatch.setattr(news_service, "_translate_text", fake_translate)
    result = await translate_news("Gold rises", "Markets move higher", Settings())

    assert result.title_zh == "译文：Gold rises"
    assert result.summary_zh == "译文：Markets move higher"
    assert result.provider == "Google Translate（MyMemory 备用）"
    assert calls == ["Gold rises", "Markets move higher"]


@pytest.mark.anyio
async def test_translation_tries_second_google_host(monkeypatch: pytest.MonkeyPatch) -> None:
    hosts: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        hosts.append(request.url.host)
        if request.url.host == "translate.googleapis.com":
            return httpx.Response(429, json={"error": "throttled"})
        return httpx.Response(200, json=[[['比特币市场动态', 'Bitcoin market update']]])

    real_async_client = httpx.AsyncClient

    def fake_async_client(*args: object, **kwargs: object) -> httpx.AsyncClient:
        return real_async_client(transport=httpx.MockTransport(handler))

    news_service.cache.clear()
    monkeypatch.setattr(news_service.httpx, "AsyncClient", fake_async_client)
    translated = await news_service._translate_text("Bitcoin market update", Settings())

    assert translated == "比特币市场动态"
    assert hosts == [
        "translate.googleapis.com",
        "translate.google.com",
    ]
