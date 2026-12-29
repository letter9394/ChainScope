from pathlib import Path

import pytest

from app.database import AlertRuleRow
from app.models import AlertRuleCreate, HistoryPoint, MarketCoin
from app.services.alerts import AlertRepository, evaluate_alert_rules
from app.services.market import MarketDataError


@pytest.fixture
def repository(tmp_path: Path) -> AlertRepository:
    return AlertRepository(str(tmp_path / "alerts.db"))


def test_rule_can_be_created_and_removed(repository: AlertRepository) -> None:
    created = repository.add_rule(
        AlertRuleCreate(
            coin_id="bitcoin",
            metric="risk_score",
            operator="gte",
            threshold=65,
        )
    )

    assert created.symbol == "BTC"
    assert repository.list_rules()[0].threshold == 65
    assert repository.remove_rule(created.id) is True
    assert repository.list_rules() == []


def test_alert_only_fires_on_safe_to_triggered_transition(repository: AlertRepository) -> None:
    rule = repository.add_rule(
        AlertRuleCreate(
            coin_id="bitcoin",
            metric="price_change_24h",
            operator="lte",
            threshold=-5,
        )
    )

    first = repository.evaluate({("bitcoin", "price_change_24h"): -7})
    duplicate = repository.evaluate({("bitcoin", "price_change_24h"): -8})
    repository.evaluate({("bitcoin", "price_change_24h"): -2})
    second = repository.evaluate({("bitcoin", "price_change_24h"): -6})

    assert first[0].rule_id == rule.id
    assert duplicate == []
    assert len(second) == 1
    assert len(repository.list_events()) == 2


def test_rule_can_be_paused_without_losing_history(repository: AlertRepository) -> None:
    rule = repository.add_rule(AlertRuleCreate(
        coin_id="bitcoin", metric="risk_score", operator="gte", threshold=65,
    ))
    assert len(repository.evaluate({("bitcoin", "risk_score"): 72})) == 1
    paused = repository.set_rule_enabled(rule.id, False)

    assert paused is not None and paused.enabled is False
    assert paused.is_triggered is True
    assert repository.list_events()[0].rule_id == rule.id
    assert repository.list_rules(enabled_only=True) == []
    assert repository.evaluate({("bitcoin", "risk_score"): 50}) == []
    assert len(repository.list_events()) == 1

    resumed = repository.set_rule_enabled(rule.id, True)
    assert resumed is not None and resumed.enabled is True
    assert repository.evaluate({("bitcoin", "risk_score"): 80}) == []
    repository.evaluate({("bitcoin", "risk_score"): 50})
    assert len(repository.evaluate({("bitcoin", "risk_score"): 70})) == 1
    assert len(repository.list_events()) == 2


def test_rule_status_update_is_user_scoped(repository: AlertRepository) -> None:
    rule = repository.add_rule(AlertRuleCreate(
        coin_id="bitcoin", metric="risk_score", operator="gte", threshold=65,
    ))
    other_user = AlertRepository(repository.database, user_id=2)
    assert other_user.set_rule_enabled(rule.id, False) is None
    assert repository.list_rules()[0].enabled is True


def test_event_can_be_acknowledged(repository: AlertRepository) -> None:
    repository.add_rule(
        AlertRuleCreate(
            coin_id="ethereum",
            metric="risk_score",
            operator="gte",
            threshold=60,
        )
    )
    event = repository.evaluate({("ethereum", "risk_score"): 78})[0]

    acknowledged = repository.acknowledge_event(event.id)

    assert acknowledged is not None
    assert acknowledged.acknowledged_at is not None
    assert repository.list_events(unacknowledged_only=True) == []


class FakeMarketClient:
    async def get_markets(self) -> list[MarketCoin]:
        return [
            MarketCoin(
                id="bitcoin",
                symbol="BTC",
                name="Bitcoin",
                current_price=65_000,
                price_change_percentage_24h=-6.5,
            )
        ]

    async def get_history(self, coin_id: str, days: int) -> list[HistoryPoint]:
        return [
            HistoryPoint(timestamp=index * 86_400_000, price=100 + index, volume=1_000)
            for index in range(max(8, days))
        ]


@pytest.mark.anyio
async def test_live_evaluation_collects_market_reading(repository: AlertRepository) -> None:
    repository.add_rule(
        AlertRuleCreate(
            coin_id="bitcoin",
            metric="price_change_24h",
            operator="lte",
            threshold=-5,
        )
    )

    result = await evaluate_alert_rules(repository, FakeMarketClient())  # type: ignore[arg-type]

    assert result.evaluated_rules == 1
    assert result.triggered_events[0].observed_value == -6.5
    assert len(result.active_events) == 1


@pytest.mark.anyio
async def test_unavailable_history_only_skips_affected_asset(repository: AlertRepository) -> None:
    class PartialHistory(FakeMarketClient):
        async def get_history(self, coin_id: str, days: int) -> list[HistoryPoint]:
            if coin_id == "ethereum":
                raise MarketDataError("offline")
            return await super().get_history(coin_id, days)

    def create(coin_id: str, threshold: int) -> int:
        return repository.add_rule(AlertRuleCreate(
            coin_id=coin_id, metric="risk_score", operator="gte", threshold=threshold,
        )).id

    skipped_ids = [create("ethereum", 0), create("ethereum", 50)]
    risk_id = create("solana", 0)
    repository.set_rule_enabled(create("ethereum", 60), False)
    price_id = repository.add_rule(AlertRuleCreate(
        coin_id="bitcoin", metric="price_change_24h", operator="lte", threshold=-5,
    )).id
    result = await evaluate_alert_rules(repository, PartialHistory())

    assert result.skipped_rule_ids == skipped_ids
    assert result.skipped_rules == result.evaluated_rules == 2
    assert {event.rule_id for event in result.triggered_events} == {risk_id, price_id}


@pytest.mark.anyio
async def test_unavailable_market_does_not_block_risk(repository: AlertRepository) -> None:
    class NoMarket(FakeMarketClient):
        async def get_markets(self) -> list[MarketCoin]:
            raise MarketDataError("offline")

    quote = repository.add_rule(AlertRuleCreate(
        coin_id="bitcoin", metric="price_change_24h", operator="lte", threshold=-5,
    ))
    risk = repository.add_rule(AlertRuleCreate(
        coin_id="bitcoin", metric="risk_score", operator="gte", threshold=0,
    ))
    result = await evaluate_alert_rules(repository, NoMarket())

    assert result.evaluated_rules == result.skipped_rules == 1
    assert result.skipped_rule_ids == [quote.id]
    assert [event.rule_id for event in result.triggered_events] == [risk.id]


@pytest.mark.anyio
async def test_stale_and_missing_changes_neither_trigger_nor_reset(repository: AlertRepository) -> None:
    class Quotes(FakeMarketClient):
        quote = MarketCoin(
            id="bitcoin", symbol="BTC", name="Bitcoin", current_price=65_000,
            price_change_percentage_24h=-6, is_stale=True,
        )

        async def get_markets(self) -> list[MarketCoin]:
            return [self.quote]

    rule = repository.add_rule(AlertRuleCreate(
        coin_id="bitcoin", metric="price_change_24h", operator="lte", threshold=-5,
    ))
    client = Quotes()
    stale = await evaluate_alert_rules(repository, client)
    assert stale.evaluated_rules == 0 and stale.skipped_rules == 1
    assert stale.skipped_rule_ids == [rule.id]
    assert stale.triggered_events == []
    client.quote.is_stale = False
    first = await evaluate_alert_rules(repository, client)
    assert first.skipped_rules == 0 and len(first.triggered_events) == 1

    for stale_flag, change in [(True, -2), (False, None), (False, float("nan"))]:
        client.quote.is_stale = stale_flag
        client.quote.price_change_percentage_24h = change
        skipped = await evaluate_alert_rules(repository, client)
        assert skipped.skipped_rule_ids == [rule.id]
        assert skipped.active_events == first.triggered_events
        assert repository.list_rules()[0].is_triggered
    client.quote.price_change_percentage_24h = -7
    assert (await evaluate_alert_rules(repository, client)).triggered_events == []


def test_old_negative_score_rules_remain_readable(repository: AlertRepository) -> None:
    with repository.database.session() as session:
        session.add(AlertRuleRow(
            user_id=repository.user_id, coin_id="bitcoin", symbol="BTC",
            metric="risk_score", operator="gte", threshold=-1,
        ))
        session.commit()
    rule = repository.list_rules()[0]
    assert rule.threshold == -1
    assert repository.set_rule_enabled(rule.id, False).enabled is False
