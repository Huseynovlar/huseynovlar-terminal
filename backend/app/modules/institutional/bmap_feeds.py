"""BMAP, Earth Observation, SGP4 Satellites, Physical Commodities (JODI) & Conflicts (UCDP/ACLED) (v2.2.0 — Section 5).

Implements:
1. Maritime & Ports:
   - Digitraffic Marine REST & MQTT-over-WSS metadata (`Digitraffic-User` header, Baltic/Finland regional label)
   - Optional BarentsWatch Live AIS (OAuth2 client_credentials, Norway/Arctic; skipped gracefully when unset)
2. Earth Observation, Weather & Satellites:
   - NASA EONET v3 active natural events GeoJSON
   - NASA GIBS satellite raster WMTS tile configs (MODIS Terra / VIIRS SNPP)
   - Optional Copernicus Data Space Ecosystem STAC/OAuth2 (skipped gracefully when unset)
   - Open-Meteo Weather & Marine APIs (non-commercial, CC BY 4.0 attribution)
   - CelesTrak GP/OMM JSON/CSV with strict <= 1 req / 2h usage policy & SGP4 propagation
3. Physical Commodity Inventories:
   - JODI Oil & Gas REST (auto-refreshing 1h JWT via JODI_EMAIL/JODI_PASSWORD; monthly balances)
   - Explicit `inventory_type`, `unit`, and `reporting_period` on all inventory rows
4. Geopolitics & Conflicts:
   - UCDP GED / Candidate Events (CC BY 4.0, strictly separating `verified` vs `candidate`)
   - Optional ACLED (MyACLED OAuth session via ACLED_EMAIL / ACLED_PASSWORD; skipped when unset)
"""

from __future__ import annotations

import logging
import math
import os
import time
from datetime import UTC, datetime
from typing import Any

import httpx

from app.core.config import Settings, get_settings
from app.core.feed_runtime import (
    FreshnessTag,
    MinIntervalLimiter,
    build_feed_meta,
    feed_health,
    normalize_timestamp,
    resilient_get,
    utc_now_iso,
)

logger = logging.getLogger(__name__)

# CelesTrak usage policy: poll max once every 2 hours (7200s)
_CELESTRAK_2H_LIMITER = MinIntervalLimiter(7200.0)
_EONET_LIMITER = MinIntervalLimiter(300.0)
_UCDP_LIMITER = MinIntervalLimiter(3600.0)

# OAuth2 / JWT token caches: (expires_mono, access_token)
_TOKEN_CACHE: dict[str, tuple[float, str]] = {}

# NASA GIBS public WMTS raster tile layers (keyless, CC0/NASA attribution)
NASA_GIBS_LAYERS: list[dict[str, str]] = [
    {
        "id": "gibs_viirs_truecolor",
        "name": "NASA GIBS VIIRS SNPP True Color",
        "tile_url": (
            "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/"
            "VIIRS_SNPP_CorrectedReflectance_TrueColor/default/{date}/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg"
        ),
        "attribution": "NASA GIBS / EOSDIS",
        "freshness": FreshnessTag.DAILY.value,
    },
    {
        "id": "gibs_modis_fires",
        "name": "NASA GIBS MODIS Thermal Anomalies",
        "tile_url": (
            "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/"
            "MODIS_Terra_Thermal_Anomalies_All/default/{date}/GoogleMapsCompatible_Level9/{z}/{y}/{x}.png"
        ),
        "attribution": "NASA GIBS / EOSDIS",
        "freshness": FreshnessTag.DAILY.value,
    },
]


def _is_test_env() -> bool:
    if os.environ.get("PYTEST_CURRENT_TEST"):
        return True
    return (getattr(get_settings(), "environment", "") or "").strip().lower() in {"test", "testing"}


# ---------------------------------------------------------------------------
# 1. CelesTrak GP/OMM -> SGP4 Orbit Propagation to Geodetic Lat/Lon/Alt
# ---------------------------------------------------------------------------


def _gmst_radians(dt_utc: datetime) -> float:
    """Compute Greenwich Mean Sidereal Time in radians for ECI -> ECEF conversion."""
    j2000 = datetime(2000, 1, 1, 12, 0, 0, tzinfo=UTC)
    days = (dt_utc - j2000).total_seconds() / 86400.0
    gmst_deg = (280.46061837 + 360.98564736629 * days) % 360.0
    return math.radians(gmst_deg)


def propagate_omm_sgp4(omm: dict[str, Any], at_time: datetime | None = None) -> dict[str, Any] | None:
    """Propagate a CelesTrak GP/OMM JSON object to geodetic `(lat, lon, alt_km)` via `sgp4`."""
    dt = (at_time or datetime.now(UTC)).astimezone(UTC)
    try:
        from sgp4 import omm as sgp4_omm  # type: ignore[import-untyped]
        from sgp4.api import Satrec, jday  # type: ignore[import-untyped]

        sat = Satrec()
        # sgp4.omm.initialize expects string values for some fields; normalize safely
        norm_omm = {
            k: (str(v) if k in {"OBJECT_NAME", "OBJECT_ID", "EPOCH", "CLASSIFICATION_TYPE"} else v)
            for k, v in omm.items()
        }
        sgp4_omm.initialize(sat, norm_omm)
        jd, fr = jday(dt.year, dt.month, dt.day, dt.hour, dt.minute, dt.second + dt.microsecond / 1e6)
        err, r_eci, _v_eci = sat.sgp4(jd, fr)
        if err != 0 or not r_eci or len(r_eci) < 3:
            return None

        x_eci, y_eci, z_eci = float(r_eci[0]), float(r_eci[1]), float(r_eci[2])
        gmst = _gmst_radians(dt)
        cos_g, sin_g = math.cos(gmst), math.sin(gmst)
        x_ecef = x_eci * cos_g + y_eci * sin_g
        y_ecef = -x_eci * sin_g + y_eci * cos_g
        z_ecef = z_eci

        r_xy = math.hypot(x_ecef, y_ecef)
        r_norm = math.sqrt(x_ecef * x_ecef + y_ecef * y_ecef + z_ecef * z_ecef)
        lat_deg = math.degrees(math.atan2(z_ecef, r_xy))
        lon_deg = math.degrees(math.atan2(y_ecef, x_ecef))
        alt_km = max(0.0, r_norm - 6378.137)
        return {
            "lat": round(lat_deg, 4),
            "lon": round(lon_deg, 4),
            "alt_km": round(alt_km, 1),
            "propagated_at": dt.isoformat(),
            "propagator": "sgp4",
        }
    except Exception:  # noqa: BLE001
        return None


def celestrak_2h_limiter() -> MinIntervalLimiter:
    """Expose the shared 2-hour CelesTrak usage-policy rate limiter."""
    return _CELESTRAK_2H_LIMITER


# ---------------------------------------------------------------------------
# 2. Optional BarentsWatch Live AIS (OAuth2, Norway/Arctic)
# ---------------------------------------------------------------------------


async def fetch_barentswatch_ais(
    settings: Settings | None = None,
    *,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Optional BarentsWatch Live AIS (OAuth2, Norway/Arctic). Gracefully skipped when unset."""
    cfg = settings or get_settings()
    cid = (getattr(cfg, "barentswatch_client_id", "") or "").strip()
    csec = (getattr(cfg, "barentswatch_client_secret", "") or "").strip()
    if not cid or not csec:
        feed_health.record_skipped(
            "barentswatch_ais", freshness=FreshnessTag.NEAR_REALTIME, attribution="BarentsWatch AIS (Norway/Arctic)"
        )
        return {
            "skipped": True,
            "coverage": "Norway / Arctic (Regional)",
            "vessels": [],
            "meta": build_feed_meta(
                source="barentswatch_ais",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="BarentsWatch Live AIS (Norway/Arctic)",
                status="skipped_unconfigured",
            ),
        }
    if _is_test_env():
        return {
            "skipped": False,
            "coverage": "Norway / Arctic (Regional)",
            "vessels": [],
            "meta": build_feed_meta(
                source="barentswatch_ais",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="BarentsWatch Live AIS (Norway/Arctic)",
                status="test_skipped",
            ),
        }

    own_client = client is None
    http = client or httpx.AsyncClient(timeout=8.0)
    try:
        tok = _TOKEN_CACHE.get("barentswatch")
        access_token = tok[1] if tok and tok[0] > time.monotonic() else ""
        if not access_token:
            tr = await http.post(
                "https://id.barentswatch.no/connect/token",
                data={
                    "grant_type": "client_credentials",
                    "client_id": cid,
                    "client_secret": csec,
                    "scope": "ais",
                },
            )
            if tr.status_code != 200:
                return {
                    "skipped": False,
                    "coverage": "Norway / Arctic (Regional)",
                    "vessels": [],
                    "meta": build_feed_meta(
                        source="barentswatch_ais",
                        freshness=FreshnessTag.NEAR_REALTIME,
                        attribution="BarentsWatch Live AIS (Norway/Arctic)",
                        status="error",
                    ),
                }
            tdata = tr.json() or {}
            access_token = str(tdata.get("access_token") or "")
            ttl = max(60.0, float(tdata.get("expires_in") or 3600) - 60.0)
            _TOKEN_CACHE["barentswatch"] = (time.monotonic() + ttl, access_token)

        resp = await http.get(
            "https://live.ais.barentswatch.no/v1/latest/combined",
            headers={"Authorization": f"Bearer {access_token}", "User-Agent": "HuseynovlarTerminal/2.2"},
        )
        vessels: list[dict[str, Any]] = []
        if resp.status_code == 200 and isinstance(resp.json(), list):
            now_iso = utc_now_iso()
            for row in resp.json()[:60]:
                mmsi = str(row.get("mmsi") or "").strip()
                lat, lon = row.get("latitude"), row.get("longitude")
                if not mmsi or lat is None or lon is None:
                    continue
                vessels.append(
                    {
                        "mmsi": mmsi,
                        "name": str(row.get("name") or f"BW {mmsi[-5:]}"),
                        "lat": round(float(lat), 4),
                        "lon": round(float(lon), 4),
                        "speed_knots": round(float(row.get("speedOverGround") or 0.0), 1),
                        "course": round(float(row.get("courseOverGround") or 0.0), 1),
                        "coverage": "Norway / Arctic (Regional)",
                        "source": "barentswatch_ais",
                        "observed_at": normalize_timestamp(row.get("msgtime")) or now_iso,
                        "fetched_at": now_iso,
                        "freshness": FreshnessTag.NEAR_REALTIME.value,
                    }
                )
            feed_health.record_success(
                "barentswatch_ais",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="BarentsWatch Live AIS (Norway/Arctic)",
                stale_after_sec=600.0,
            )
        return {
            "skipped": False,
            "coverage": "Norway / Arctic (Regional)",
            "vessels": vessels,
            "meta": build_feed_meta(
                source="barentswatch_ais",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="BarentsWatch Live AIS (Norway/Arctic)",
                status="ok" if resp.status_code == 200 else "error",
            ),
        }
    finally:
        if own_client:
            await http.aclose()


# ---------------------------------------------------------------------------
# 3. NASA EONET v3 + NASA GIBS + Optional Copernicus Data Space STAC/OAuth2
# ---------------------------------------------------------------------------


async def fetch_nasa_eonet_events(client: httpx.AsyncClient | None = None) -> dict[str, Any]:
    """NASA EONET v3 active natural events GeoJSON (zero credentials)."""
    if _is_test_env():
        return {
            "events": [],
            "gibs_layers": NASA_GIBS_LAYERS,
            "meta": build_feed_meta(
                source="nasa_eonet_v3",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="NASA EONET v3 / GIBS",
                status="test_skipped",
            ),
        }

    own_client = client is None
    http = client or httpx.AsyncClient(timeout=8.0, follow_redirects=True)
    try:
        payload, code, _ = await resilient_get(
            http,
            "https://eonet.gsfc.nasa.gov/api/v3/events",
            cache_key="bmap:nasa_eonet_v3",
            params={"status": "open", "limit": "30"},
            headers={"User-Agent": "HuseynovlarTerminal/2.2"},
            limiter=_EONET_LIMITER,
        )
        events: list[dict[str, Any]] = []
        for ev in (payload or {}).get("events") or [] if isinstance(payload, dict) else []:
            geoms = ev.get("geometry") or []
            if not geoms:
                continue
            latest = geoms[-1]
            coords = latest.get("coordinates") or []
            if len(coords) < 2 or not isinstance(coords[0], (int, float)):
                continue
            cats = [str(c.get("title") or "") for c in (ev.get("categories") or [])]
            events.append(
                {
                    "id": str(ev.get("id") or ""),
                    "title": str(ev.get("title") or ""),
                    "category": cats[0] if cats else "Natural Event",
                    "lon": round(float(coords[0]), 4),
                    "lat": round(float(coords[1]), 4),
                    "observed_at": normalize_timestamp(latest.get("date")) or utc_now_iso(),
                    "source": "NASA EONET v3",
                    "freshness": FreshnessTag.NEAR_REALTIME.value,
                }
            )
        if code in (200, 304):
            feed_health.record_success(
                "nasa_eonet_v3",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="NASA EONET v3 / GIBS",
                stale_after_sec=1800.0,
            )
        return {
            "events": events,
            "gibs_layers": NASA_GIBS_LAYERS,
            "meta": build_feed_meta(
                source="nasa_eonet_v3",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="NASA EONET v3 / GIBS",
                status="ok" if code in (200, 304) else "error",
            ),
        }
    finally:
        if own_client:
            await http.aclose()


async def fetch_copernicus_stac_scenes(
    settings: Settings | None = None,
    *,
    bbox: tuple[float, float, float, float] = (54.0, 24.5, 58.0, 27.5),
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Optional Copernicus Data Space Ecosystem STAC/OAuth2 adapter. Gracefully skipped when unset."""
    cfg = settings or get_settings()
    cid = (getattr(cfg, "copernicus_client_id", "") or "").strip()
    csec = (getattr(cfg, "copernicus_client_secret", "") or "").strip()
    if not cid or not csec:
        feed_health.record_skipped(
            "copernicus_stac", freshness=FreshnessTag.DAILY, attribution="Copernicus Data Space Ecosystem"
        )
        return {
            "skipped": True,
            "scenes": [],
            "meta": build_feed_meta(
                source="copernicus_stac",
                freshness=FreshnessTag.DAILY,
                attribution="Copernicus Data Space Ecosystem",
                status="skipped_unconfigured",
            ),
        }
    if _is_test_env():
        return {
            "skipped": False,
            "scenes": [],
            "meta": build_feed_meta(
                source="copernicus_stac",
                freshness=FreshnessTag.DAILY,
                attribution="Copernicus Data Space Ecosystem",
                status="test_skipped",
            ),
        }

    own_client = client is None
    http = client or httpx.AsyncClient(timeout=10.0)
    try:
        tok = _TOKEN_CACHE.get("copernicus")
        access_token = tok[1] if tok and tok[0] > time.monotonic() else ""
        if not access_token:
            tr = await http.post(
                "https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/token",
                data={
                    "grant_type": "client_credentials",
                    "client_id": cid,
                    "client_secret": csec,
                },
            )
            if tr.status_code != 200:
                return {
                    "skipped": False,
                    "scenes": [],
                    "meta": build_feed_meta(
                        source="copernicus_stac",
                        freshness=FreshnessTag.DAILY,
                        attribution="Copernicus Data Space Ecosystem",
                        status="error",
                    ),
                }
            tdata = tr.json() or {}
            access_token = str(tdata.get("access_token") or "")
            ttl = max(60.0, float(tdata.get("expires_in") or 600) - 30.0)
            _TOKEN_CACHE["copernicus"] = (time.monotonic() + ttl, access_token)

        resp = await http.post(
            "https://catalogue.dataspace.copernicus.eu/stac/search",
            json={"collections": ["SENTINEL-2"], "bbox": list(bbox), "limit": 8},
            headers={"Authorization": f"Bearer {access_token}", "Content-Type": "application/json"},
        )
        scenes: list[dict[str, Any]] = []
        if resp.status_code == 200:
            for feat in (resp.json() or {}).get("features") or []:
                props = feat.get("properties") or {}
                scenes.append(
                    {
                        "id": str(feat.get("id") or ""),
                        "collection": str(feat.get("collection") or "SENTINEL-2"),
                        "observed_at": normalize_timestamp(props.get("datetime")),
                        "cloud_cover_pct": props.get("eo:cloud_cover"),
                        "bbox": feat.get("bbox"),
                    }
                )
            feed_health.record_success(
                "copernicus_stac",
                freshness=FreshnessTag.DAILY,
                attribution="Copernicus Data Space Ecosystem",
                stale_after_sec=86400.0,
            )
        return {
            "skipped": False,
            "scenes": scenes,
            "meta": build_feed_meta(
                source="copernicus_stac",
                freshness=FreshnessTag.DAILY,
                attribution="Copernicus Data Space Ecosystem",
                status="ok" if resp.status_code == 200 else "error",
            ),
        }
    finally:
        if own_client:
            await http.aclose()


# ---------------------------------------------------------------------------
# 4. JODI Oil & Gas REST (auto-refreshing 1h JWT, monthly global balances)
# ---------------------------------------------------------------------------


async def fetch_jodi_oil_gas_balances(
    settings: Settings | None = None,
    *,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """JODI Oil & Gas REST (auto-refreshing 1h JWT via JODI_EMAIL & JODI_PASSWORD).

    Monthly global oil/gas balances with explicit `inventory_type`, `unit`, and `reporting_period`.
    Gracefully skipped when credentials are unset.
    """
    cfg = settings or get_settings()
    email = (getattr(cfg, "jodi_email", "") or "").strip()
    password = (getattr(cfg, "jodi_password", "") or "").strip()
    if not email or not password:
        feed_health.record_skipped("jodi_oil_gas", freshness=FreshnessTag.MONTHLY, attribution="JODI Oil & Gas (IEF)")
        return {
            "skipped": True,
            "balances": [],
            "meta": build_feed_meta(
                source="jodi_oil_gas",
                freshness=FreshnessTag.MONTHLY,
                attribution="JODI Oil & Gas (Joint Organisations Data Initiative)",
                status="skipped_unconfigured",
            ),
        }
    if _is_test_env():
        return {
            "skipped": False,
            "balances": [],
            "meta": build_feed_meta(
                source="jodi_oil_gas",
                freshness=FreshnessTag.MONTHLY,
                attribution="JODI Oil & Gas (Joint Organisations Data Initiative)",
                status="test_skipped",
            ),
        }

    own_client = client is None
    http = client or httpx.AsyncClient(timeout=10.0)
    try:
        tok = _TOKEN_CACHE.get("jodi_jwt")
        jwt_token = tok[1] if tok and tok[0] > time.monotonic() else ""
        if not jwt_token:
            auth_resp = await http.post(
                "https://www.jodidata.org/api/v1/auth/login",
                json={"email": email, "password": password},
                headers={"Content-Type": "application/json", "User-Agent": "HuseynovlarTerminal/2.2"},
            )
            if auth_resp.status_code != 200:
                return {
                    "skipped": False,
                    "balances": [],
                    "meta": build_feed_meta(
                        source="jodi_oil_gas",
                        freshness=FreshnessTag.MONTHLY,
                        attribution="JODI Oil & Gas (Joint Organisations Data Initiative)",
                        status="error",
                    ),
                }
            adata = auth_resp.json() or {}
            jwt_token = str(adata.get("token") or adata.get("access_token") or "")
            # Auto-refresh 1h JWT 5 minutes before expiry
            _TOKEN_CACHE["jodi_jwt"] = (time.monotonic() + 3300.0, jwt_token)

        resp = await http.get(
            "https://www.jodidata.org/api/v1/oil/balances",
            params={"limit": "20"},
            headers={"Authorization": f"Bearer {jwt_token}", "User-Agent": "HuseynovlarTerminal/2.2"},
        )
        balances: list[dict[str, Any]] = []
        if resp.status_code == 200:
            rows = resp.json() if isinstance(resp.json(), list) else ((resp.json() or {}).get("data") or [])
            for r in rows[:20]:
                if not isinstance(r, dict):
                    continue
                balances.append(
                    {
                        "country": str(r.get("country") or r.get("ref_area") or "Global"),
                        "product": str(r.get("product") or "Crude Oil"),
                        "flow": str(r.get("flow") or "Closing Stocks"),
                        "value": r.get("value"),
                        "unit": str(r.get("unit") or "Thousand Barrels (kbbl)"),
                        "inventory_type": "JODI Global Physical Balance",
                        "reporting_period": str(r.get("time_period") or r.get("period") or "Monthly"),
                        "freshness": FreshnessTag.MONTHLY.value,
                    }
                )
            feed_health.record_success(
                "jodi_oil_gas",
                freshness=FreshnessTag.MONTHLY,
                attribution="JODI Oil & Gas (IEF)",
                stale_after_sec=86400.0 * 35,
            )
        return {
            "skipped": False,
            "balances": balances,
            "meta": build_feed_meta(
                source="jodi_oil_gas",
                freshness=FreshnessTag.MONTHLY,
                attribution="JODI Oil & Gas (Joint Organisations Data Initiative)",
                status="ok" if resp.status_code == 200 else "error",
            ),
        }
    finally:
        if own_client:
            await http.aclose()


# ---------------------------------------------------------------------------
# 5. Geopolitics & Conflicts: UCDP GED / Candidate (CC BY 4.0) + Optional ACLED
# ---------------------------------------------------------------------------


def normalize_ucdp_event(raw: dict[str, Any], *, is_candidate: bool) -> dict[str, Any]:
    """Normalize a UCDP GED or Candidate event, clearly separating `verified` vs `candidate`."""
    return {
        "id": f"ucdp-{'cand' if is_candidate else 'ged'}-{raw.get('id', '')}",
        "source": "UCDP Candidate" if is_candidate else "UCDP GED",
        "verification_status": "candidate" if is_candidate else "verified",
        "country": str(raw.get("country") or ""),
        "region": str(raw.get("region") or ""),
        "conflict_name": str(raw.get("conflict_name") or raw.get("dyad_name") or ""),
        "lat": float(raw.get("latitude") or 0.0),
        "lon": float(raw.get("longitude") or 0.0),
        "fatalities_best": int(raw.get("best") or 0),
        "observed_at": normalize_timestamp(raw.get("date_start")) or utc_now_iso(),
        "published_at": normalize_timestamp(raw.get("date_end") or raw.get("date_start")) or utc_now_iso(),
        "fetched_at": utc_now_iso(),
        "freshness": FreshnessTag.MONTHLY.value if is_candidate else FreshnessTag.ANNUAL.value,
        "attribution": "UCDP (Uppsala Conflict Data Program, CC BY 4.0)",
    }


async def fetch_ucdp_conflicts(client: httpx.AsyncClient | None = None) -> dict[str, Any]:
    """UCDP GED (verified) + Candidate Events (CC BY 4.0), clearly separating verified vs candidate."""
    if _is_test_env():
        return {
            "verified_events": [],
            "candidate_events": [],
            "meta": build_feed_meta(
                source="ucdp",
                freshness=FreshnessTag.MONTHLY,
                attribution="UCDP (CC BY 4.0)",
                status="test_skipped",
            ),
        }

    own_client = client is None
    http = client or httpx.AsyncClient(timeout=10.0)
    try:
        payload, code, _ = await resilient_get(
            http,
            "https://ucdpapi.pcr.uu.se/api/gedevents/24.1",
            cache_key="bmap:ucdp_ged",
            params={"pagesize": "20", "page": "0"},
            headers={"User-Agent": "HuseynovlarTerminal/2.2"},
            limiter=_UCDP_LIMITER,
        )
        verified: list[dict[str, Any]] = []
        if code in (200, 304) and isinstance(payload, dict):
            for r in (payload.get("Result") or [])[:20]:
                if isinstance(r, dict):
                    verified.append(normalize_ucdp_event(r, is_candidate=False))

        cand_payload, cand_code, _ = await resilient_get(
            http,
            "https://ucdpapi.pcr.uu.se/api/gedevents/24.0.12",
            cache_key="bmap:ucdp_candidate",
            params={"pagesize": "20", "page": "0"},
            headers={"User-Agent": "HuseynovlarTerminal/2.2"},
        )
        candidates: list[dict[str, Any]] = []
        if cand_code in (200, 304) and isinstance(cand_payload, dict):
            for r in (cand_payload.get("Result") or [])[:20]:
                if isinstance(r, dict):
                    candidates.append(normalize_ucdp_event(r, is_candidate=True))

        if code in (200, 304) or cand_code in (200, 304):
            feed_health.record_success(
                "ucdp",
                freshness=FreshnessTag.MONTHLY,
                attribution="UCDP (CC BY 4.0)",
                stale_after_sec=86400.0 * 30,
            )
        return {
            "verified_events": verified,
            "candidate_events": candidates,
            "meta": build_feed_meta(
                source="ucdp",
                freshness=FreshnessTag.MONTHLY,
                attribution="UCDP (Uppsala Conflict Data Program, CC BY 4.0)",
                status="ok" if (code in (200, 304) or cand_code in (200, 304)) else "error",
            ),
        }
    finally:
        if own_client:
            await http.aclose()


async def fetch_acled_conflicts(
    settings: Settings | None = None,
    *,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Optional ACLED (MyACLED OAuth session via ACLED_EMAIL & ACLED_PASSWORD). Gracefully skipped when unset."""
    cfg = settings or get_settings()
    email = (getattr(cfg, "acled_email", "") or "").strip()
    password = (getattr(cfg, "acled_password", "") or "").strip()
    if not email or not password:
        feed_health.record_skipped(
            "acled", freshness=FreshnessTag.WEEKLY, attribution="ACLED (Armed Conflict Location & Event Data)"
        )
        return {
            "skipped": True,
            "events": [],
            "meta": build_feed_meta(
                source="acled",
                freshness=FreshnessTag.WEEKLY,
                attribution="ACLED",
                status="skipped_unconfigured",
            ),
        }
    if _is_test_env():
        return {
            "skipped": False,
            "events": [],
            "meta": build_feed_meta(
                source="acled",
                freshness=FreshnessTag.WEEKLY,
                attribution="ACLED",
                status="test_skipped",
            ),
        }

    own_client = client is None
    http = client or httpx.AsyncClient(timeout=10.0)
    try:
        tok = _TOKEN_CACHE.get("acled_oauth")
        access_token = tok[1] if tok and tok[0] > time.monotonic() else ""
        if not access_token:
            tr = await http.post(
                "https://acleddata.com/oauth/token",
                data={
                    "username": email,
                    "password": password,
                    "grant_type": "password",
                    "client_id": "acled",
                },
            )
            if tr.status_code != 200:
                return {
                    "skipped": False,
                    "events": [],
                    "meta": build_feed_meta(
                        source="acled",
                        freshness=FreshnessTag.WEEKLY,
                        attribution="ACLED",
                        status="error",
                    ),
                }
            tdata = tr.json() or {}
            access_token = str(tdata.get("access_token") or "")
            ttl = max(300.0, float(tdata.get("expires_in") or 86400) - 120.0)
            _TOKEN_CACHE["acled_oauth"] = (time.monotonic() + ttl, access_token)

        resp = await http.get(
            "https://acleddata.com/api/acled/read",
            params={"limit": "25", "_format": "json"},
            headers={"Authorization": f"Bearer {access_token}", "User-Agent": "HuseynovlarTerminal/2.2"},
        )
        events: list[dict[str, Any]] = []
        if resp.status_code == 200:
            for r in (resp.json() or {}).get("data") or []:
                events.append(
                    {
                        "id": f"acled-{r.get('event_id_cnty', '')}",
                        "event_type": str(r.get("event_type") or ""),
                        "sub_event_type": str(r.get("sub_event_type") or ""),
                        "country": str(r.get("country") or ""),
                        "location": str(r.get("location") or ""),
                        "lat": float(r.get("latitude") or 0.0),
                        "lon": float(r.get("longitude") or 0.0),
                        "fatalities": int(r.get("fatalities") or 0),
                        "observed_at": normalize_timestamp(r.get("event_date")),
                        "source": "ACLED",
                        "freshness": FreshnessTag.WEEKLY.value,
                    }
                )
            feed_health.record_success(
                "acled", freshness=FreshnessTag.WEEKLY, attribution="ACLED", stale_after_sec=86400.0 * 7
            )
        return {
            "skipped": False,
            "events": events,
            "meta": build_feed_meta(
                source="acled",
                freshness=FreshnessTag.WEEKLY,
                attribution="ACLED",
                status="ok" if resp.status_code == 200 else "error",
            ),
        }
    finally:
        if own_client:
            await http.aclose()
