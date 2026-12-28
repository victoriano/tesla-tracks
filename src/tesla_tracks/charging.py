"""Supercharger sessions with their price, from the Fleet API charging history.

Tesla only knows what it billed itself, so this covers Superchargers (paid or covered by credits);
home and third-party charging has no price here.

    GET /api/1/dx/charging/history   (scope vehicle_charging_cmds)

The raw answer is kept in data/raw/charging_history.json and flattened into
data/derived/supercharger_sessions.parquet, one row per session:
    cost        what was charged, VAT included (sum of totalDue of every fee)
    list_cost   what the energy would have cost without free credits (rate x usage)
"""

from __future__ import annotations

import json
import logging
import time
from datetime import datetime
from pathlib import Path

import pyarrow as pa

from . import fleet
from .settings import Settings
from .storage import write_parquet_atomic

log = logging.getLogger("tesla_tracks.charging")

REFRESH_SECONDS = 30 * 60  # charging_history does not show up as billed usage in the developer dashboard
PAGE_SIZE = 50

SESSION_SCHEMA = pa.schema(
    [
        ("session_id", pa.string()),
        ("vin", pa.string()),
        ("site", pa.string()),
        ("country", pa.string()),
        ("start_ts", pa.timestamp("us", tz="UTC")),
        ("end_ts", pa.timestamp("us", tz="UTC")),
        ("energy_kwh", pa.float64()),  # billed energy at the charger
        ("price_per_kwh", pa.float64()),
        ("cost", pa.float64()),  # paid, VAT included
        ("cost_net", pa.float64()),  # paid, without VAT
        ("list_cost", pa.float64()),  # value of the session at the posted rate (before credits)
        ("idle_fee", pa.float64()),  # congestion / idle fees included in cost
        ("currency", pa.string()),
        ("pricing", pa.string()),  # e.g. PAYMENT, CREDIT, CREDIT_PARTIAL_PAYMENT
        ("paid", pa.bool_()),
    ]
)


def _ts(v: str | None):
    return datetime.fromisoformat(v) if v else None


def _sum(values) -> float:
    return round(sum(v for v in values if isinstance(v, (int, float))), 4)


def flatten(sessions: list[dict]) -> list[dict]:
    rows = []
    for s in sessions:
        fees = s.get("fees") or []
        energy = [f for f in fees if f.get("feeType") == "CHARGING"]
        other = [f for f in fees if f.get("feeType") != "CHARGING"]
        kwh = _sum(f.get(k) for f in energy if f.get("uom") == "kwh" for k in ("usageBase", "usageTier1", "usageTier2"))
        list_cost = _sum(
            (f.get(f"rate{t}") or 0) * (f.get(f"usage{t}") or 0)
            for f in fees
            for t in ("Base", "Tier1", "Tier2", "Tier3", "Tier4")
        )
        rows.append(
            {
                "session_id": str(s.get("sessionId")),
                "vin": s.get("vin"),
                "site": s.get("siteLocationName"),
                "country": s.get("countryCode"),
                "start_ts": _ts(s.get("chargeStartDateTime")),
                "end_ts": _ts(s.get("unlatchDateTime") or s.get("chargeStopDateTime")),
                "energy_kwh": kwh or None,
                "price_per_kwh": next((f.get("rateBase") for f in energy if f.get("uom") == "kwh"), None),
                "cost": _sum(f.get("totalDue") for f in fees),
                "cost_net": _sum(f.get("netDue") for f in fees),
                "list_cost": round(list_cost, 2),
                "idle_fee": _sum(f.get("totalDue") for f in other),
                "currency": next((f.get("currencyCode") for f in fees if f.get("currencyCode")), None),
                "pricing": energy[0].get("pricingType") if energy else None,
                "paid": all(f.get("isPaid", True) for f in fees),
            }
        )
    return rows


def fetch(s: Settings) -> list[dict]:
    sessions: list[dict] = []
    page = 1
    while True:
        r = fleet.api(s, "GET", "/api/1/dx/charging/history", params={"pageNo": page, "pageSize": PAGE_SIZE})
        batch = r.get("data") or []
        sessions += batch
        if not batch or len(sessions) >= (r.get("totalResults") or 0):
            return sessions
        page += 1


def sync(s: Settings) -> int:
    """Download the charging history and rewrite the derived table. Returns the number of sessions."""
    sessions = fetch(s)
    raw = s.raw_dir / "charging_history.json"
    raw.parent.mkdir(parents=True, exist_ok=True)
    tmp = raw.with_suffix(".tmp")
    tmp.write_text(json.dumps(sessions))
    tmp.replace(raw)
    write(s.derived_dir, sessions)
    return len(sessions)


def write(derived_dir: Path, sessions: list[dict]) -> None:
    table = pa.Table.from_pylist(flatten(sessions), schema=SESSION_SCHEMA)
    write_parquet_atomic(table, derived_dir / "supercharger_sessions.parquet")


class Poller:
    """Refresh the history now and then from the ingester; silent when the app is not logged in."""

    def __init__(self, s: Settings):
        self.s = s
        # Count from the last saved answer, so restarting the ingester does not trigger an extra billed call.
        raw = s.raw_dir / "charging_history.json"
        self.last = raw.stat().st_mtime if raw.exists() else 0.0

    def tick(self) -> None:
        if not self.s.tokens_file.exists() or time.time() - self.last < REFRESH_SECONDS:
            return
        self.last = time.time()
        log.info("charging history: %d sessions", sync(self.s))
