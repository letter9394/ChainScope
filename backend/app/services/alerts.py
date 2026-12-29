from __future__ import annotations

import asyncio
import math
from datetime import UTC, datetime

from sqlalchemy import delete, select

from app.config import Settings
from app.database import AlertEventRow, AlertRuleRow, Database, NotificationDeliveryRow, utcnow
from app.models import (
    AlertEvaluationResponse, AlertEvent, AlertRule, AlertRuleCreate, DerivativesSnapshot, NewsResponse,
)
from app.services.derivatives import get_derivatives_snapshot
from app.services.market import CoinGeckoClient, MarketDataError, SUPPORTED_COINS
from app.services.news import get_news
from app.services.risk import assess_risk


METRIC_LABELS = {"risk_score": "综合风险分", "price_change_24h": "24 小时涨跌幅"}


def _timestamp(value: datetime) -> str:
    # SQLite strips timezone information from the UTC timestamps we write.
    return (value if value.tzinfo is not None else value.replace(tzinfo=UTC)).isoformat()


class DuplicateAlertRuleError(Exception):
    """The user already has a rule with the same monitoring condition."""


class AlertRepository:
    """User-scoped alert rules, transition state, and events."""

    def __init__(self, database: Database | str, user_id: int = 1) -> None:
        self.database = database if isinstance(database, Database) else Database(database)
        self.user_id = user_id

    @staticmethod
    def _rule_model(row: AlertRuleRow) -> AlertRule:
        return AlertRule(
            id=row.id, coin_id=row.coin_id, symbol=row.symbol, metric=row.metric,
            operator=row.operator, threshold=row.threshold, enabled=row.enabled,
            is_triggered=row.is_triggered, created_at=_timestamp(row.created_at),
            last_triggered_at=_timestamp(row.last_triggered_at) if row.last_triggered_at else None,
        )

    @staticmethod
    def _event_model(row: AlertEventRow) -> AlertEvent:
        return AlertEvent(
            id=row.id, rule_id=row.rule_id, coin_id=row.coin_id, symbol=row.symbol,
            metric=row.metric, operator=row.operator, threshold=row.threshold,
            observed_value=row.observed_value, severity=row.severity, title=row.title,
            message=row.message, triggered_at=_timestamp(row.triggered_at),
            acknowledged_at=_timestamp(row.acknowledged_at) if row.acknowledged_at else None,
        )

    @staticmethod
    def user_ids_with_enabled_rules(database: Database) -> list[int]:
        with database.session() as session:
            return list(session.scalars(
                select(AlertRuleRow.user_id).where(AlertRuleRow.enabled.is_(True)).distinct()
            ).all())

    def list_rules(self, *, enabled_only: bool = False) -> list[AlertRule]:
        query = select(AlertRuleRow).where(AlertRuleRow.user_id == self.user_id)
        if enabled_only:
            query = query.where(AlertRuleRow.enabled.is_(True))
        query = query.order_by(AlertRuleRow.created_at.desc(), AlertRuleRow.id.desc())
        with self.database.session() as session:
            return [self._rule_model(row) for row in session.scalars(query).all()]

    def add_rule(self, rule: AlertRuleCreate) -> AlertRule:
        if rule.coin_id not in SUPPORTED_COINS:
            raise ValueError(f"Unsupported coin: {rule.coin_id}")
        with self.database.session() as session:
            existing = session.scalar(select(AlertRuleRow.id).where(
                AlertRuleRow.user_id == self.user_id,
                AlertRuleRow.coin_id == rule.coin_id,
                AlertRuleRow.metric == rule.metric,
                AlertRuleRow.operator == rule.operator,
                AlertRuleRow.threshold == rule.threshold,
            ).limit(1))
            if existing is not None:
                raise DuplicateAlertRuleError("相同的预警规则已存在，请在下方查看已有规则。")
            row = AlertRuleRow(
                user_id=self.user_id, coin_id=rule.coin_id, symbol=SUPPORTED_COINS[rule.coin_id],
                metric=rule.metric, operator=rule.operator, threshold=rule.threshold,
            )
            session.add(row)
            session.commit()
            session.refresh(row)
            return self._rule_model(row)

    def set_rule_enabled(self, rule_id: int, enabled: bool) -> AlertRule | None:
        with self.database.session() as session:
            row = session.scalar(select(AlertRuleRow).where(
                AlertRuleRow.id == rule_id, AlertRuleRow.user_id == self.user_id,
            ))
            if row is None:
                return None
            # Preserve the transition state and event history while monitoring is paused.
            row.enabled = enabled
            session.commit()
            session.refresh(row)
            return self._rule_model(row)

    def remove_rule(self, rule_id: int) -> bool:
        with self.database.session() as session:
            event_ids = select(AlertEventRow.id).where(
                AlertEventRow.rule_id == rule_id,
                AlertEventRow.user_id == self.user_id,
            )
            # SQLite does not always enforce FK cascades in local deployments.
            # Remove dependents explicitly so it matches PostgreSQL behavior.
            session.execute(delete(NotificationDeliveryRow).where(
                NotificationDeliveryRow.event_id.in_(event_ids),
                NotificationDeliveryRow.user_id == self.user_id,
            ))
            session.execute(delete(AlertEventRow).where(
                AlertEventRow.rule_id == rule_id,
                AlertEventRow.user_id == self.user_id,
            ))
            result = session.execute(delete(AlertRuleRow).where(
                AlertRuleRow.id == rule_id, AlertRuleRow.user_id == self.user_id,
            ))
            session.commit()
            return bool(result.rowcount)

    def list_events(self, *, unacknowledged_only: bool = False, limit: int = 50) -> list[AlertEvent]:
        query = select(AlertEventRow).where(AlertEventRow.user_id == self.user_id)
        if unacknowledged_only:
            query = query.where(AlertEventRow.acknowledged_at.is_(None))
        query = query.order_by(AlertEventRow.triggered_at.desc(), AlertEventRow.id.desc()).limit(limit)
        with self.database.session() as session:
            return [self._event_model(row) for row in session.scalars(query).all()]

    def acknowledge_event(self, event_id: int) -> AlertEvent | None:
        with self.database.session() as session:
            row = session.scalar(select(AlertEventRow).where(
                AlertEventRow.id == event_id, AlertEventRow.user_id == self.user_id,
            ))
            if row is None:
                return None
            if row.acknowledged_at is None:
                row.acknowledged_at = utcnow()
                session.commit()
                session.refresh(row)
            return self._event_model(row)

    def evaluate(self, readings: dict[tuple[str, str], float]) -> list[AlertEvent]:
        return self.evaluate_with_status(readings).triggered_events

    def evaluate_with_status(self, readings: dict[tuple[str, str], float]) -> AlertEvaluationResponse:
        # Rules can be paused or deleted while providers are responding.
        # Count the same enabled rows we actually evaluate in this transaction.
        triggered: list[AlertEvent] = []
        skipped: list[int] = []
        now = utcnow()
        with self.database.session() as session:
            rows = session.scalars(select(AlertRuleRow).where(
                AlertRuleRow.user_id == self.user_id, AlertRuleRow.enabled.is_(True),
            ).order_by(AlertRuleRow.id).with_for_update()).all()
            for row in rows:
                rule = self._rule_model(row)
                observed = readings.get((rule.coin_id, rule.metric))
                if observed is None or not math.isfinite(observed):
                    skipped.append(rule.id)
                    continue
                condition_met = observed >= rule.threshold if rule.operator == "gte" else observed <= rule.threshold
                if not condition_met:
                    row.is_triggered = False
                    continue
                if row.is_triggered:
                    continue
                severity = self._severity(rule, observed)
                title, message = self._event_copy(rule, observed)
                event_row = AlertEventRow(
                    user_id=self.user_id, rule_id=row.id, coin_id=row.coin_id, symbol=row.symbol,
                    metric=row.metric, operator=row.operator, threshold=row.threshold,
                    observed_value=observed, severity=severity, title=title, message=message,
                    triggered_at=now,
                )
                session.add(event_row)
                row.is_triggered = True
                row.last_triggered_at = now
                session.flush()
                triggered.append(self._event_model(event_row))
            session.commit()
        return AlertEvaluationResponse(
            evaluated_rules=len(rows) - len(skipped),
            skipped_rules=len(skipped),
            skipped_rule_ids=skipped,
            triggered_events=triggered,
            active_events=self.list_events(unacknowledged_only=True),
        )

    @staticmethod
    def _severity(rule: AlertRule, observed: float) -> str:
        if rule.metric == "risk_score" and observed >= 75:
            return "critical"
        if rule.metric == "price_change_24h" and observed <= -8:
            return "critical"
        return "warning"

    @staticmethod
    def _event_copy(rule: AlertRule, observed: float) -> tuple[str, str]:
        comparator = "达到或高于" if rule.operator == "gte" else "达到或低于"
        suffix = "分" if rule.metric == "risk_score" else "%"
        return (
            f"{rule.symbol} {METRIC_LABELS[rule.metric]}已越过阈值",
            f"当前值 {observed:.2f}{suffix}，已{comparator}你设置的 {rule.threshold:g}{suffix}。",
        )


async def _price_readings(client: CoinGeckoClient) -> dict[tuple[str, str], float]:
    return {
        (market.id, "price_change_24h"): market.price_change_percentage_24h
        for market in await client.get_markets()
        if not market.is_stale and market.price_change_percentage_24h is not None
    }


async def _risk_reading(
    client: CoinGeckoClient, coin_id: str, settings: Settings | None,
) -> dict[tuple[str, str], float]:
    history = await client.get_history(coin_id, 30)
    if any(
        not math.isfinite(point.price) or point.price <= 0
        or (point.volume is not None and (not math.isfinite(point.volume) or point.volume < 0))
        for point in history
    ):
        raise MarketDataError("Invalid historical data")
    derivatives = news = None
    if settings is not None:
        # Use the same optional inputs and fallback behavior as the dashboard.
        derivatives, news = await asyncio.gather(
            get_derivatives_snapshot(settings, coin_id),
            get_news(settings, coin_id=coin_id, limit=6),
            return_exceptions=True,
        )
    assessment = assess_risk(
        coin_id, SUPPORTED_COINS[coin_id], history,
        derivatives=derivatives if isinstance(derivatives, DerivativesSnapshot) else None,
        news_articles=news.articles if isinstance(news, NewsResponse) else None,
    )
    return {(coin_id, "risk_score"): float(assessment.score)}


async def evaluate_alert_rules(
    repository: AlertRepository,
    client: CoinGeckoClient,
    settings: Settings | None = None,
) -> AlertEvaluationResponse:
    rules = repository.list_rules(enabled_only=True)
    coins = {rule.coin_id for rule in rules if rule.metric == "risk_score"}
    requests = [_risk_reading(client, coin_id, settings) for coin_id in coins]
    if any(rule.metric == "price_change_24h" for rule in rules):
        requests.append(_price_readings(client))
    readings: dict[tuple[str, str], float] = {}
    for result in await asyncio.gather(*requests, return_exceptions=True):
        if isinstance(result, (MarketDataError, TimeoutError, ValueError, ArithmeticError)):
            continue
        if isinstance(result, BaseException):
            raise result
        readings.update(result)
    return repository.evaluate_with_status(readings)
