from datetime import UTC, datetime

import pytest

import app.main as main_module
from app.config import Settings
from app.database import Database
from app.models import (
    RiskBacktestResult, RiskTemporalStabilityPeriod, RiskTemporalStabilityResult,
)
from app.services.drift import RiskDriftRepository


def result_with_status(status: str) -> RiskBacktestResult:
    temporal = RiskTemporalStabilityResult(
        model_name="v0.7 时间稳定性与漂移监控",
        status=status,
        selected_key="fixed",
        selected_label="固定跌幅",
        horizon_days=7,
        lift_change=-0.6 if status == "deteriorating" else 0.1,
        brier_skill_change=-0.1 if status == "deteriorating" else 0.02,
        event_rate_change_percent_points=3.5,
        verdict="test fixture",
        periods=[
            RiskTemporalStabilityPeriod(
                period=1,
                holdout_start=1,
                holdout_end=2,
                holdout_points=60,
                event_days=18,
                signal_count=6,
                baseline_hit_rate_percent=30,
                precision_percent=60,
                lift=2.0,
                brier_skill_score=0.08,
                calibration_error_percent=5,
                passed=True,
            )
        ],
    )
    return RiskBacktestResult.model_construct(
        coin_id="bitcoin",
        symbol="BTC",
        temporal_stability=temporal,
    )


def test_same_day_snapshot_is_updated_without_duplicate_event(tmp_path) -> None:
    repository = RiskDriftRepository(Database(str(tmp_path / "drift.db")))

    first, first_event = repository.record_result(
        result_with_status("stable"),
        observed_at=datetime(2026, 9, 28, 1, tzinfo=UTC),
    )
    second, second_event = repository.record_result(
        result_with_status("stable"),
        observed_at=datetime(2026, 9, 28, 2, tzinfo=UTC),
    )
    state = repository.asset_states({"bitcoin": "BTC"})[0]

    assert first_event is None
    assert second_event is None
    assert first.id == second.id
    assert len(state.history) == 1
    assert state.current is not None
    assert state.current.observed_at.startswith("2026-09-28T02:00:00")


def test_status_transition_is_recorded_once_and_recovery_is_preserved(tmp_path) -> None:
    repository = RiskDriftRepository(Database(str(tmp_path / "transitions.db")))
    repository.record_result(
        result_with_status("stable"),
        observed_at=datetime(2026, 9, 27, 1, tzinfo=UTC),
    )

    _, deterioration = repository.record_result(
        result_with_status("deteriorating"),
        observed_at=datetime(2026, 9, 28, 1, tzinfo=UTC),
    )
    _, duplicate = repository.record_result(
        result_with_status("deteriorating"),
        observed_at=datetime(2026, 9, 28, 2, tzinfo=UTC),
    )
    _, recovery = repository.record_result(
        result_with_status("stable"),
        observed_at=datetime(2026, 9, 29, 1, tzinfo=UTC),
    )
    events = repository.recent_events()

    assert deterioration is not None
    assert deterioration.severity == "warning"
    assert duplicate is None
    assert recovery is not None
    assert recovery.severity == "info"
    assert len(events) == 2
    assert events[0].previous_status == "deteriorating"
    assert events[0].current_status == "stable"
    assert events[1].previous_status == "stable"
    assert events[1].current_status == "deteriorating"


def test_asset_states_include_assets_without_history(tmp_path) -> None:
    repository = RiskDriftRepository(Database(str(tmp_path / "states.db")))
    repository.record_result(
        result_with_status("mixed"),
        observed_at=datetime(2026, 9, 29, 1, tzinfo=UTC),
    )

    states = repository.asset_states({"bitcoin": "BTC", "ethereum": "ETH"})

    assert states[0].current is not None
    assert states[0].current.status == "mixed"
    assert states[1].current is None
    assert states[1].history == []


@pytest.mark.anyio
@pytest.mark.parametrize("environment, delay", [("development", 5), ("production", 90)])
async def test_email_retry_ticks_do_not_repeat_expensive_drift_checks(
    tmp_path, monkeypatch, environment, delay,
) -> None:
    database = Database(str(tmp_path / "drift-schedule.db"))
    settings = Settings(
        brevo_api_key="test-key", brevo_sender_email="sender@example.com",
        risk_drift_check_seconds=2 * 60 * 60, chain_scope_env=environment,
    )
    clock = [0]
    sleeps = []
    evaluations = []
    retries = []

    class StopScheduler(Exception):
        pass

    async def fake_sleep(seconds):
        sleeps.append(seconds)
        if len(sleeps) == 6:
            raise StopScheduler
        clock[0] += seconds

    async def fake_evaluate(_database, _settings):
        evaluations.append(clock[0])

    async def fake_retry(_self):
        retries.append(clock[0])
        if len(retries) == 1:
            raise RuntimeError("temporary provider failure")
        return {"sent": 0, "failed": 0, "suppressed": 0, "deduplicated": 0}

    monkeypatch.setattr(main_module, "monotonic", lambda: clock[0])
    monkeypatch.setattr(main_module.asyncio, "sleep", fake_sleep)
    monkeypatch.setattr(main_module, "_evaluate_risk_drift_monitor", fake_evaluate)
    monkeypatch.setattr(main_module.NotificationService, "retry_failed_drift_events", fake_retry)

    with pytest.raises(StopScheduler):
        await main_module._run_risk_drift_monitor(database, settings)

    assert evaluations == [delay, delay + 7_200]
    assert retries == [delay + 1_800, delay + 3_600, delay + 5_400]
    assert sleeps == [delay, 1_800, 1_800, 1_800, 1_800, 1_800]
