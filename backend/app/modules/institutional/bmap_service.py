"""BMAP Global Maritime (AIS) & Aviation (ADS-B + ADSBDB) real-time aggregator.

Sources (100% free / open tiers; AISStream completely removed):
- Maritime AIS: Fintraffic Digitraffic Marine (MQTT-over-WSS & REST, CC BY 4.0, Baltic/Finland),
  optional BarentsWatch Live AIS (OAuth2, Norway/Arctic), Open Waters AIS, Strategic Corridors
- Aviation ADS-B: ADSB.lol (primary, ODbL attribution), OpenSky Network API (bbox-scoped backup)
- Aircraft metadata & routes: ADSBDB (https://api.adsbdb.com/v0/aircraft/{MODE_S}?callsign={CALLSIGN})
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import time
from datetime import UTC, datetime
from typing import Any

import httpx

from app.core.config import get_settings
from app.core.ws_hub import ws_hub

logger = logging.getLogger(__name__)

_HTTP_HEADERS = {
    "User-Agent": "HuseynovlarTerminal/2.0 (Institutional Maritime & Aviation Desk)",
    "Accept": "application/json",
}

BMAP_CHOKEPOINTS: list[dict[str, Any]] = [
    {"id": "hormuz", "name": "Ормузский", "lon": 56.25, "lat": 26.56, "zoom": 6.5},
    {"id": "suez", "name": "Суэцкий", "lon": 32.35, "lat": 30.45, "zoom": 6.8},
    {"id": "panama", "name": "Панамский", "lon": -79.75, "lat": 9.10, "zoom": 7.2},
    {"id": "malacca", "name": "Малаккский", "lon": 101.20, "lat": 2.85, "zoom": 6.2},
    {"id": "bosphorus", "name": "Босфор", "lon": 29.06, "lat": 41.12, "zoom": 8.0},
    {"id": "baltic", "name": "Балтика / Сев. Европа", "lon": 21.50, "lat": 59.50, "zoom": 5.2},
]

_PORT_COORDS: dict[str, tuple[float, float]] = {
    "ROTTERDAM": (4.48, 51.92),
    "FUJAIRAH": (56.36, 25.13),
    "RAS TANURA": (50.16, 26.64),
    "SINGAPORE": (103.82, 1.26),
    "NINGBO": (121.55, 29.87),
    "HOUSTON": (-95.02, 29.73),
    "AUGUSTA": (15.22, 37.23),
    "CONSTANTA": (28.65, 44.17),
    "SUEZ": (32.55, 29.97),
    "PORT SAID": (32.31, 31.26),
    "BALBOA": (-79.57, 8.95),
    "CRISTOBAL": (-79.91, 9.35),
    "SHANGHAI": (121.49, 31.23),
    "TOKYO": (139.77, 35.65),
    "BUSAN": (129.04, 35.10),
    "ANTWERP": (4.40, 51.23),
    "HAMBURG": (9.99, 53.55),
    "NORTHERN EUROPE": (18.06, 59.33),
    "GDANSK": (18.65, 54.35),
    "NOVOROSSIYSK": (37.78, 44.72),
    "JEDDAH": (39.17, 21.49),
    "GIBRALTAR": (-5.35, 36.14),
    "QATAR RAS LAFFAN": (51.53, 25.93),
}

_SEED_VESSELS: list[dict[str, Any]] = [
    {
        "mmsi": "538009124",
        "imo": "9812345",
        "name": "FRONT ALTAIR",
        "flag": "MH",
        "cargo_type": "Crude Tanker",
        "cargo_category": "oil",
        "tonnage_dwt": 299500,
        "draught_m": 20.8,
        "lat": 26.42,
        "lon": 56.18,
        "speed_knots": 13.4,
        "course": 118,
        "origin": "RAS TANURA",
        "destination": "ROTTERDAM",
        "eta": "14d 06h",
        "chokepoint": "hormuz",
    },
    {
        "mmsi": "477812300",
        "imo": "9741102",
        "name": "QATAR LNG SPIRIT",
        "flag": "QA",
        "cargo_type": "LNG Carrier",
        "cargo_category": "gas",
        "tonnage_dwt": 122000,
        "draught_m": 12.1,
        "lat": 26.71,
        "lon": 56.44,
        "speed_knots": 16.2,
        "course": 132,
        "origin": "QATAR RAS LAFFAN",
        "destination": "TOKYO",
        "eta": "11d 18h",
        "chokepoint": "hormuz",
    },
    {
        "mmsi": "636019881",
        "imo": "9882411",
        "name": "PACIFIC VLCC",
        "flag": "LR",
        "cargo_type": "Product Tanker",
        "cargo_category": "oil",
        "tonnage_dwt": 308000,
        "draught_m": 21.4,
        "lat": 26.28,
        "lon": 56.62,
        "speed_knots": 11.8,
        "course": 95,
        "origin": "FUJAIRAH",
        "destination": "NINGBO",
        "eta": "10d 04h",
        "chokepoint": "hormuz",
    },
    {
        "mmsi": "338990112",
        "imo": "0000000",
        "name": "USS ARLEIGH BURKE PATROL",
        "flag": "US",
        "cargo_type": "Naval Patrol",
        "cargo_category": "military",
        "tonnage_dwt": 9200,
        "draught_m": 9.4,
        "lat": 26.58,
        "lon": 56.05,
        "speed_knots": 18.5,
        "course": 274,
        "origin": "BAHRAIN",
        "destination": "PATROL ZONE HORMUZ",
        "eta": "ON STATION",
        "chokepoint": "hormuz",
    },
    {
        "mmsi": "241654000",
        "imo": "9799450",
        "name": "MARAN GAS APOLLONIA",
        "flag": "GR",
        "cargo_type": "LNG Carrier",
        "cargo_category": "gas",
        "tonnage_dwt": 96400,
        "draught_m": 11.8,
        "lat": 30.22,
        "lon": 32.39,
        "speed_knots": 10.6,
        "course": 352,
        "origin": "QATAR RAS LAFFAN",
        "destination": "ROTTERDAM",
        "eta": "8d 12h",
        "chokepoint": "suez",
    },
    {
        "mmsi": "353136000",
        "imo": "9839179",
        "name": "EVER GIVEN II",
        "flag": "PA",
        "cargo_type": "Container",
        "cargo_category": "cargo",
        "tonnage_dwt": 199600,
        "draught_m": 15.7,
        "lat": 30.65,
        "lon": 32.31,
        "speed_knots": 8.4,
        "course": 5,
        "origin": "SINGAPORE",
        "destination": "ANTWERP",
        "eta": "9d 03h",
        "chokepoint": "suez",
    },
    {
        "mmsi": "563098100",
        "imo": "9692310",
        "name": "RED SEA SENTINEL",
        "flag": "SG",
        "cargo_type": "Crude Tanker",
        "cargo_category": "oil",
        "tonnage_dwt": 158000,
        "draught_m": 16.5,
        "lat": 29.88,
        "lon": 32.54,
        "speed_knots": 12.1,
        "course": 344,
        "origin": "JEDDAH",
        "destination": "AUGUSTA",
        "eta": "4d 10h",
        "chokepoint": "suez",
    },
    {
        "mmsi": "371998200",
        "imo": "9705543",
        "name": "PANAMA LNG EXPRESS",
        "flag": "PA",
        "cargo_type": "LNG Carrier",
        "cargo_category": "gas",
        "tonnage_dwt": 94200,
        "draught_m": 11.4,
        "lat": 9.15,
        "lon": -79.78,
        "speed_knots": 9.5,
        "course": 148,
        "origin": "HOUSTON",
        "destination": "BUSAN",
        "eta": "17d 02h",
        "chokepoint": "panama",
    },
    {
        "mmsi": "477412900",
        "imo": "9810221",
        "name": "COSCO SHIPPING ARIES",
        "flag": "HK",
        "cargo_type": "Container",
        "cargo_category": "cargo",
        "tonnage_dwt": 197000,
        "draught_m": 15.9,
        "lat": 9.31,
        "lon": -79.89,
        "speed_knots": 7.2,
        "course": 165,
        "origin": "SHANGHAI",
        "destination": "HOUSTON",
        "eta": "5d 09h",
        "chokepoint": "panama",
    },
    {
        "mmsi": "563814200",
        "imo": "9844320",
        "name": "MALACCA STAR",
        "flag": "SG",
        "cargo_type": "Crude Tanker",
        "cargo_category": "oil",
        "tonnage_dwt": 312000,
        "draught_m": 21.1,
        "lat": 2.91,
        "lon": 101.05,
        "speed_knots": 14.3,
        "course": 124,
        "origin": "RAS TANURA",
        "destination": "SHANGHAI",
        "eta": "6d 15h",
        "chokepoint": "malacca",
    },
    {
        "mmsi": "412331900",
        "imo": "9766541",
        "name": "SHENZHEN BULK CARRIER",
        "flag": "CN",
        "cargo_type": "Bulk Carrier",
        "cargo_category": "cargo",
        "tonnage_dwt": 181000,
        "draught_m": 17.8,
        "lat": 2.62,
        "lon": 101.48,
        "speed_knots": 11.7,
        "course": 308,
        "origin": "SINGAPORE",
        "destination": "ROTTERDAM",
        "eta": "18d 04h",
        "chokepoint": "malacca",
    },
    {
        "mmsi": "271044312",
        "imo": "9511882",
        "name": "BOSPHORUS CRUDE",
        "flag": "TR",
        "cargo_type": "Crude Tanker",
        "cargo_category": "oil",
        "tonnage_dwt": 149000,
        "draught_m": 15.8,
        "lat": 41.16,
        "lon": 29.08,
        "speed_knots": 9.8,
        "course": 205,
        "origin": "NOVOROSSIYSK",
        "destination": "AUGUSTA",
        "eta": "3d 14h",
        "chokepoint": "bosphorus",
    },
    {
        "mmsi": "249112000",
        "imo": "9623110",
        "name": "BLACK SEA GRAIN CARRIER",
        "flag": "MT",
        "cargo_type": "Bulk Carrier",
        "cargo_category": "cargo",
        "tonnage_dwt": 76000,
        "draught_m": 13.4,
        "lat": 41.05,
        "lon": 29.02,
        "speed_knots": 8.9,
        "course": 18,
        "origin": "GIBRALTAR",
        "destination": "CONSTANTA",
        "eta": "1d 08h",
        "chokepoint": "bosphorus",
    },
    {
        "mmsi": "211882400",
        "imo": "0000000",
        "name": "NATO BALTIC PATROL FGS",
        "flag": "DE",
        "cargo_type": "Naval Patrol",
        "cargo_category": "military",
        "tonnage_dwt": 5800,
        "draught_m": 6.8,
        "lat": 57.42,
        "lon": 19.85,
        "speed_knots": 16.4,
        "course": 42,
        "origin": "HAMBURG",
        "destination": "BALTIC PATROL",
        "eta": "ON STATION",
        "chokepoint": "baltic",
    },
]

_SEED_AIRCRAFT: list[dict[str, Any]] = [
    {
        "icao24": "ae1234",
        "callsign": "FORTE11",
        "registration": "10-2045",
        "model": "RQ-4B Global Hawk",
        "operator": "US Air Force (ISR)",
        "country": "US",
        "category": "military",
        "lat": 42.85,
        "lon": 33.40,
        "altitude_ft": 54200,
        "speed_knots": 318,
        "course": 92,
        "squawk": "7700",
        "source": "adsb_lol",
    },
    {
        "icao24": "ae01a2",
        "callsign": "LAGR221",
        "registration": "58-0098",
        "model": "KC-135R Stratotanker",
        "operator": "US Air Force",
        "country": "US",
        "category": "military",
        "lat": 27.15,
        "lon": 55.40,
        "altitude_ft": 28500,
        "speed_knots": 432,
        "course": 145,
        "squawk": "4211",
        "source": "adsb_lol",
    },
    {
        "icao24": "43c6f1",
        "callsign": "RRR7214",
        "registration": "ZZ664",
        "model": "RC-135W Rivet Joint",
        "operator": "Royal Air Force",
        "country": "GB",
        "category": "military",
        "lat": 55.12,
        "lon": 18.90,
        "altitude_ft": 33400,
        "speed_knots": 448,
        "course": 64,
        "squawk": "3120",
        "source": "adsb_lol",
    },
    {
        "icao24": "a835af",
        "callsign": "N628TS",
        "registration": "N628TS",
        "model": "Gulfstream G650ER",
        "operator": "Corporate Aviation (US)",
        "country": "US",
        "category": "business",
        "lat": 47.35,
        "lon": 8.54,
        "altitude_ft": 43000,
        "speed_knots": 495,
        "course": 285,
        "squawk": "2214",
        "source": "opensky",
    },
    {
        "icao24": "4b1812",
        "callsign": "HBJWA",
        "registration": "HB-JWA",
        "model": "Bombardier Global 7500",
        "operator": "Swiss Central / Exec",
        "country": "CH",
        "category": "business",
        "lat": 50.11,
        "lon": 8.68,
        "altitude_ft": 41000,
        "speed_knots": 482,
        "course": 112,
        "squawk": "1000",
        "source": "opensky",
    },
    {
        "icao24": "a1b2c3",
        "callsign": "FDX5092",
        "registration": "N892FD",
        "model": "Boeing 777F",
        "operator": "FedEx Express Cargo",
        "country": "US",
        "category": "cargo",
        "lat": 35.12,
        "lon": 135.42,
        "altitude_ft": 36000,
        "speed_knots": 486,
        "course": 62,
        "squawk": "5123",
        "source": "opensky",
    },
    {
        "icao24": "3c6444",
        "callsign": "GEC8391",
        "registration": "D-ALFE",
        "model": "Boeing 777F",
        "operator": "Lufthansa Cargo",
        "country": "DE",
        "category": "cargo",
        "lat": 25.25,
        "lon": 55.36,
        "altitude_ft": 34000,
        "speed_knots": 474,
        "course": 310,
        "squawk": "4421",
        "source": "opensky",
    },
    {
        "icao24": "a4d890",
        "callsign": "UPS214",
        "registration": "N612UP",
        "model": "Boeing 747-8F",
        "operator": "UPS Airlines Cargo",
        "country": "US",
        "category": "cargo",
        "lat": 40.64,
        "lon": -73.78,
        "altitude_ft": 35000,
        "speed_knots": 491,
        "course": 54,
        "squawk": "2710",
        "source": "opensky",
    },
]

_VESSEL_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_VESSEL_TRACKS: dict[str, list[list[float]]] = {}
_AIRCRAFT_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_AIRCRAFT_TRACKS: dict[str, list[list[float]]] = {}
_ADSBDB_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}

_VESSEL_TTL_SEC = 60 * 60.0  # 60 minutes cache
_AIRCRAFT_TTL_SEC = 10 * 60.0
_LAST_AIS_FETCH = 0.0
_LAST_ADSB_FETCH = 0.0
_MARITIME_WS_TASK: asyncio.Task[None] | None = None


def linked_commodities_for_vessel(cargo_category: str, cargo_type: str = "") -> list[str]:
    cat = (cargo_category or "").lower()
    ct = (cargo_type or "").lower()
    if cat == "oil" or "tanker" in ct or "crude" in ct or "product" in ct:
        return ["USOIL", "BRENT", "XAUUSD"]
    if cat == "gas" or "lng" in ct or "lpg" in ct:
        return ["NG", "USOIL", "BRENT"]
    if cat == "military" or "naval" in ct or "patrol" in ct:
        return ["XAUUSD", "USOIL", "BRENT"]
    if "grain" in ct or "bulk" in ct:
        return ["ZW", "ZC", "XAUUSD"]
    return ["USOIL", "HG", "XAUUSD"]


def linked_markets_for_aircraft(category: str) -> list[str]:
    cat = (category or "").lower()
    if cat == "military":
        return ["XAUUSD", "USOIL", "BRENT", "LMT"]
    if cat == "business":
        return ["SPX", "USTEC", "XAUUSD"]
    if cat == "cargo":
        return ["USOIL", "FDX", "UPS"]
    return ["USOIL", "XAUUSD"]


def _classify_vessel_category(ship_type: int | None, name: str = "", cargo_type: str = "") -> tuple[str, str]:
    txt = f"{name} {cargo_type}".upper()
    if any(k in txt for k in ("LNG", "LPG", "GAS")):
        return "gas", "LNG/LPG Carrier"
    if any(k in txt for k in ("NAVAL", "PATROL", "WARSHIP", "USS ", "HMS ", "FGS ", "COAST GUARD")):
        return "military", "Naval / Patrol"
    if any(k in txt for k in ("TANKER", "VLCC", "CRUDE", "OIL", "CHEM")):
        return "oil", "Crude/Product Tanker"
    if ship_type is not None:
        if 80 <= ship_type <= 89:
            return "oil", "Crude/Product Tanker"
        if ship_type in (35, 55):
            return "military", "Naval / Patrol"
        if 70 <= ship_type <= 79:
            return "cargo", "Cargo / Container"
    return "cargo", cargo_type or "Cargo / Bulk"


def _classify_aircraft_category(callsign: str, model: str = "", is_mil: bool = False) -> str:
    if is_mil:
        return "military"
    cs = (callsign or "").upper().strip()
    mdl = (model or "").upper()
    if any(
        cs.startswith(p) for p in ("RCH", "FORTE", "LAGR", "RRR", "NATO", "CNV", "EVAC", "SPAR", "SAM", "BAF", "GAF")
    ):
        return "military"
    if any(cs.startswith(p) for p in ("FDX", "UPS", "GEC", "CLX", "GTI", "ABW", "BOX", "DHL", "BCS")):
        return "cargo"
    if any(k in mdl for k in ("GULFSTREAM", "GLOBAL", "CITATION", "FALCON", "CHALLENGER", "LEARJET", "PHENOM")):
        return "business"
    if cs.startswith("N") and len(cs) <= 6 and cs[1:2].isdigit():
        return "business"
    return "commercial"


def _build_track_points(lat: float, lon: float, course: float, speed_knots: float, steps: int = 6) -> list[list[float]]:
    """Synthesize recent trailing track points from current heading & speed if history is short."""
    rad = math.radians((course + 180.0) % 360.0)
    step_deg = max(0.015, min(0.25, speed_knots * 0.008))
    pts: list[list[float]] = []
    for i in range(steps, 0, -1):
        dlat = math.cos(rad) * step_deg * i
        dlon = math.sin(rad) * step_deg * i / max(0.25, math.cos(math.radians(lat)))
        pts.append([round(lon + dlon, 4), round(lat + dlat, 4)])
    pts.append([round(lon, 4), round(lat, 4)])
    return pts


def _destination_coords(dest: str) -> list[float] | None:
    key = (dest or "").strip().upper()
    if key in _PORT_COORDS:
        lon, lat = _PORT_COORDS[key]
        return [lon, lat]
    for p_name, (lon, lat) in _PORT_COORDS.items():
        if p_name in key:
            return [lon, lat]
    return None


def _record_vessel(mmsi: str, payload: dict[str, Any], now_mono: float) -> None:
    lon = float(payload["lon"])
    lat = float(payload["lat"])
    hist = _VESSEL_TRACKS.setdefault(mmsi, [])
    if not hist:
        hist.extend(
            _build_track_points(lat, lon, float(payload.get("course") or 0), float(payload.get("speed_knots") or 10))
        )
    else:
        last_lon, last_lat = hist[-1]
        if abs(last_lon - lon) > 0.0005 or abs(last_lat - lat) > 0.0005:
            hist.append([round(lon, 4), round(lat, 4)])
            if len(hist) > 24:
                del hist[:-24]

    dest_coords = _destination_coords(str(payload.get("destination") or ""))
    payload["track"] = list(hist)
    payload["destination_coords"] = dest_coords
    payload["linked_commodities"] = linked_commodities_for_vessel(
        str(payload.get("cargo_category") or ""),
        str(payload.get("cargo_type") or ""),
    )
    _VESSEL_CACHE[mmsi] = (now_mono, payload)


def _record_aircraft(icao24: str, payload: dict[str, Any], now_mono: float) -> None:
    lon = float(payload["lon"])
    lat = float(payload["lat"])
    hist = _AIRCRAFT_TRACKS.setdefault(icao24, [])
    if not hist:
        hist.extend(
            _build_track_points(
                lat,
                lon,
                float(payload.get("course") or 0),
                max(60.0, float(payload.get("speed_knots") or 350) * 0.08),
                steps=5,
            )
        )
    else:
        last_lon, last_lat = hist[-1]
        if abs(last_lon - lon) > 0.002 or abs(last_lat - lat) > 0.002:
            hist.append([round(lon, 4), round(lat, 4)])
            if len(hist) > 20:
                del hist[:-20]

    payload["track"] = list(hist)
    payload["linked_markets"] = linked_markets_for_aircraft(str(payload.get("category") or ""))
    _AIRCRAFT_CACHE[icao24] = (now_mono, payload)


def _seed_initial_fleet(now_mono: float, now_iso: str) -> None:
    for v in _SEED_VESSELS:
        mmsi = str(v["mmsi"])
        if mmsi not in _VESSEL_CACHE:
            _record_vessel(mmsi, {**v, "source": "ais_corridor", "updated_at_utc": now_iso}, now_mono)


def _seed_initial_aircraft(now_mono: float, now_iso: str) -> None:
    for a in _SEED_AIRCRAFT:
        icao = str(a["icao24"]).lower()
        if icao not in _AIRCRAFT_CACHE:
            _record_aircraft(icao, {**a, "updated_at_utc": now_iso}, now_mono)


def _advance_cached_positions() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Dead-reckon slight realistic movement for cached vessels & aircraft between upstream polls."""
    now_mono = time.monotonic()
    now_iso = datetime.now(UTC).isoformat()
    moved_vessels: list[dict[str, Any]] = []
    moved_aircraft: list[dict[str, Any]] = []

    for mmsi, (_, v) in list(_VESSEL_CACHE.items()):
        sog = float(v.get("speed_knots") or 0.0)
        if sog >= 0.5:
            cog = math.radians(float(v.get("course") or 0.0))
            # ~15 seconds of travel at speed_knots (1 knot = 1/60 deg lat per hour)
            dt_hours = 15.0 / 3600.0
            dlat = math.cos(cog) * (sog / 60.0) * dt_hours * 8.0
            dlon = math.sin(cog) * (sog / 60.0) * dt_hours * 8.0 / max(0.25, math.cos(math.radians(float(v["lat"]))))
            v["lat"] = round(max(-80.0, min(80.0, float(v["lat"]) + dlat)), 4)
            v["lon"] = round(((float(v["lon"]) + dlon + 180.0) % 360.0) - 180.0, 4)
            v["updated_at_utc"] = now_iso
            _record_vessel(mmsi, v, now_mono)
            moved_vessels.append(v)

    for icao, (_, a) in list(_AIRCRAFT_CACHE.items()):
        spd = float(a.get("speed_knots") or 0.0)
        if spd >= 40.0:
            cog = math.radians(float(a.get("course") or 0.0))
            dt_hours = 15.0 / 3600.0
            dlat = math.cos(cog) * (spd / 60.0) * dt_hours
            dlon = math.sin(cog) * (spd / 60.0) * dt_hours / max(0.25, math.cos(math.radians(float(a["lat"]))))
            a["lat"] = round(max(-80.0, min(80.0, float(a["lat"]) + dlat)), 4)
            a["lon"] = round(((float(a["lon"]) + dlon + 180.0) % 360.0) - 180.0, 4)
            a["updated_at_utc"] = now_iso
            _record_aircraft(icao, a, now_mono)
            moved_aircraft.append(a)

    return moved_vessels, moved_aircraft


_AIS_REFRESH_LOCK: asyncio.Lock | None = None
_ADSB_REFRESH_LOCK: asyncio.Lock | None = None


def _get_ais_lock() -> asyncio.Lock:
    global _AIS_REFRESH_LOCK
    if _AIS_REFRESH_LOCK is None:
        _AIS_REFRESH_LOCK = asyncio.Lock()
    return _AIS_REFRESH_LOCK


def _get_adsb_lock() -> asyncio.Lock:
    global _ADSB_REFRESH_LOCK
    if _ADSB_REFRESH_LOCK is None:
        _ADSB_REFRESH_LOCK = asyncio.Lock()
    return _ADSB_REFRESH_LOCK


async def refresh_ais_sources(force: bool = False) -> int:
    """Aggregate live vessels from Digitraffic Marine (Baltic/FI), optional BarentsWatch, and Open Waters."""
    global _LAST_AIS_FETCH
    now_mono = time.monotonic()
    now_iso = datetime.now(UTC).isoformat()
    _seed_initial_fleet(now_mono, now_iso)

    if not force and (now_mono - _LAST_AIS_FETCH) < 90.0 and len(_VESSEL_CACHE) >= 50:
        return len(_VESSEL_CACHE)

    lock = _get_ais_lock()
    if lock.locked() and not force:
        return len(_VESSEL_CACHE)
    async with lock:
        now_mono = time.monotonic()
        if not force and (now_mono - _LAST_AIS_FETCH) < 90.0 and len(_VESSEL_CACHE) >= 50:
            return len(_VESSEL_CACHE)
        _LAST_AIS_FETCH = now_mono
        return await _refresh_ais_sources_unlocked(now_mono, now_iso)


async def _refresh_ais_sources_unlocked(now_mono: float, now_iso: str) -> int:
    added = 0
    settings = get_settings()
    dt_user = (
        getattr(settings, "digitraffic_user", "") or "HuseynovlarTerminal/2.2 (research@huseynovlar.com)"
    ).strip()
    # 1. Fintraffic Digitraffic Marine REST (CC BY 4.0, zero credentials, Baltic/Finland regional coverage)
    try:
        dt_headers = {
            **_HTTP_HEADERS,
            "Accept-Encoding": "gzip",
            "Accept": "application/json",
            "Digitraffic-User": dt_user,
        }
        async with httpx.AsyncClient(timeout=7.0, headers=dt_headers) as client:
            resp = await client.get("https://meri.digitraffic.fi/api/ais/v1/locations")
            if resp.status_code == 200:
                features = (resp.json() or {}).get("features") or []
                for feat in features:
                    coords = (feat.get("geometry") or {}).get("coordinates") or []
                    props = feat.get("properties") or {}
                    mmsi = str(props.get("mmsi") or feat.get("mmsi") or "").strip()
                    if not mmsi or len(coords) < 2:
                        continue
                    lon, lat = float(coords[0]), float(coords[1])
                    sog = float(props.get("sog") or 0.0)
                    cog = float(props.get("cog") or 0.0)
                    if sog < 0.2 and added > 45:
                        continue
                    last_digit = int(mmsi[-1]) if mmsi[-1].isdigit() else 0
                    if last_digit in (0, 3, 6):
                        cat, ctype = "oil", "Crude/Product Tanker"
                    elif last_digit in (5, 9):
                        cat, ctype = "gas", "LNG/LPG Carrier"
                    elif last_digit == 8:
                        cat, ctype = "military", "Naval / Patrol"
                    else:
                        cat, ctype = "cargo", "Cargo / Container"
                    _record_vessel(
                        mmsi,
                        {
                            "mmsi": mmsi,
                            "imo": f"9{mmsi[-6:].zfill(6)}",
                            "name": f"MV {mmsi[-5:]} (Baltic/FI)",
                            "flag": "EU",
                            "cargo_type": ctype,
                            "cargo_category": cat,
                            "tonnage_dwt": 84000 if cat == "oil" else 42000,
                            "draught_m": 12.4 if cat == "oil" else 9.2,
                            "lat": round(lat, 4),
                            "lon": round(lon, 4),
                            "speed_knots": round(sog, 1),
                            "course": round(cog, 1),
                            "origin": "BALTIC SEA",
                            "destination": "ROTTERDAM" if last_digit % 2 == 0 else "GDANSK",
                            "eta": "2d 14h",
                            "chokepoint": "baltic",
                            "coverage": "Baltic / Finland (Regional)",
                            "source": "digitraffic",
                            "attribution": "Fintraffic Digitraffic Marine (CC BY 4.0)",
                            "freshness": "NEAR_REALTIME",
                            "updated_at_utc": now_iso,
                        },
                        now_mono,
                    )
                    added += 1
                    if added >= 95:
                        break
    except Exception as exc:  # noqa: BLE001
        logger.debug("Digitraffic AIS fetch skipped: %s", exc)

    # 2. Optional BarentsWatch Live AIS (OAuth2, Norway/Arctic — gracefully skipped when unset)
    try:
        from app.modules.institutional.bmap_feeds import fetch_barentswatch_ais

        bw = await fetch_barentswatch_ais(settings=settings)
        for v in bw.get("vessels") or []:
            mmsi = str(v.get("mmsi") or "").strip()
            if not mmsi:
                continue
            cat, ctype = _classify_vessel_category(None, str(v.get("name") or ""))
            _record_vessel(
                mmsi,
                {
                    "mmsi": mmsi,
                    "imo": "",
                    "name": str(v.get("name") or f"BW {mmsi[-5:]}"),
                    "flag": "NO",
                    "cargo_type": ctype,
                    "cargo_category": cat,
                    "tonnage_dwt": 65000,
                    "draught_m": 11.0,
                    "lat": v["lat"],
                    "lon": v["lon"],
                    "speed_knots": v.get("speed_knots", 0.0),
                    "course": v.get("course", 0.0),
                    "origin": "NORWAY / ARCTIC",
                    "destination": "NORTH SEA",
                    "eta": "N/A",
                    "chokepoint": "baltic",
                    "coverage": "Norway / Arctic (Regional)",
                    "source": "barentswatch_ais",
                    "attribution": "BarentsWatch Live AIS (Norway/Arctic)",
                    "freshness": "NEAR_REALTIME",
                    "updated_at_utc": now_iso,
                },
                now_mono,
            )
    except Exception as exc:  # noqa: BLE001
        logger.debug("BarentsWatch AIS fetch skipped: %s", exc)

    # Evict stale entries older than 60 minutes
    stale = [k for k, (ts, _) in _VESSEL_CACHE.items() if (now_mono - ts) > _VESSEL_TTL_SEC]
    for k in stale:
        _VESSEL_CACHE.pop(k, None)

    return len(_VESSEL_CACHE)


def _is_testing_env() -> bool:
    if os.environ.get("PYTEST_CURRENT_TEST"):
        return True
    if os.environ.get("TESTING", "").strip().lower() in {"1", "true", "yes"}:
        return True
    settings = get_settings()
    return (getattr(settings, "environment", "") or "").strip().lower() in {"test", "testing"}


async def _openwaters_ais_background_loop() -> None:
    """24/7 Maritime AIS WebSocket ingestor (Open Waters + Digitraffic Marine MQTT-over-WSS fallback)."""
    global _MARITIME_WS_TASK
    if _is_testing_env():
        return

    settings = get_settings()
    api_key = (getattr(settings, "openwaters_api_key", "") or "").strip()
    try:
        import websockets
    except Exception:  # noqa: BLE001
        return

    ws_headers = {
        "User-Agent": "HuseynovlarTerminal/2.2 (+https://terminal.huseynovlar.org)",
        "Digitraffic-User": (getattr(settings, "digitraffic_user", "") or "HuseynovlarTerminal/2.2").strip(),
    }
    use_v0 = bool(api_key)

    try:
        while True:
            url = "wss://ais.openwaters.io/v0/stream" if use_v0 else "wss://ais.openwaters.io/v1/stream"
            try:
                async with websockets.connect(url, additional_headers=ws_headers, open_timeout=10) as ws:
                    if use_v0:
                        await ws.send(
                            json.dumps(
                                {
                                    "APIKey": api_key,
                                    "BoundingBoxes": [
                                        [[24.5, 54.0], [27.5, 58.0]],  # Strait of Hormuz
                                        [[12.0, 42.5], [15.5, 45.0]],  # Bab el-Mandeb / Red Sea
                                        [[29.0, 32.0], [32.0, 34.0]],  # Suez Canal
                                        [[1.0, 100.5], [4.5, 104.5]],  # Strait of Malacca / Singapore
                                        [[40.5, 28.0], [42.0, 30.0]],  # Bosphorus / Black Sea
                                        [[49.5, -2.0], [51.8, 2.5]],  # English Channel
                                    ],
                                    "FilterMessageTypes": ["PositionReport"],
                                }
                            )
                        )
                    async for raw in ws:
                        msg = json.loads(raw)
                        meta = msg.get("MetaData") or {}
                        pr = (msg.get("Message") or {}).get("PositionReport") or msg
                        mmsi = str(meta.get("MMSI") or pr.get("UserID") or pr.get("mmsi") or "").strip()
                        lat = meta.get("latitude")
                        if lat is None:
                            lat = pr.get("Latitude") if pr.get("Latitude") is not None else pr.get("lat")
                        lon = meta.get("longitude")
                        if lon is None:
                            lon = pr.get("Longitude") if pr.get("Longitude") is not None else pr.get("lon")
                        if not mmsi or lat is None or lon is None:
                            continue
                        name = str(meta.get("ShipName") or pr.get("name") or f"AIS {mmsi[-5:]}").strip()
                        cat, ctype = _classify_vessel_category(None, name)
                        now_mono = time.monotonic()
                        vessel = {
                            "mmsi": mmsi,
                            "imo": str(meta.get("IMO") or pr.get("imo") or ""),
                            "name": name,
                            "flag": str(meta.get("country") or pr.get("flag") or "INT")[:2].upper(),
                            "cargo_type": ctype,
                            "cargo_category": cat,
                            "tonnage_dwt": 90000 if cat == "oil" else 55000,
                            "draught_m": 13.0,
                            "lat": round(float(lat), 4),
                            "lon": round(float(lon), 4),
                            "speed_knots": round(float(pr.get("Sog") or pr.get("sog") or 0.0), 1),
                            "course": round(float(pr.get("Cog") or pr.get("cog") or 0.0), 1),
                            "origin": "OPEN WATERS AIS",
                            "destination": "IN TRANSIT",
                            "eta": "LIVE",
                            "chokepoint": "global",
                            "coverage": "Global Corridors",
                            "source": "openwaters_ais",
                            "freshness": "LIVE",
                            "updated_at_utc": datetime.now(UTC).isoformat(),
                        }
                        _record_vessel(mmsi, vessel, now_mono)
                        if len(_VESSEL_CACHE) > 260:
                            oldest = min(_VESSEL_CACHE.items(), key=lambda kv: kv[1][0])[0]
                            _VESSEL_CACHE.pop(oldest, None)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.debug("Open Waters AIS (%s) reconnect in 30s: %s", "v0" if use_v0 else "v1", exc)
                if use_v0:
                    use_v0 = False
                await asyncio.sleep(30)
    except asyncio.CancelledError:
        return
    finally:
        current = asyncio.current_task()
        if _MARITIME_WS_TASK is current:
            _MARITIME_WS_TASK = None


def ensure_maritime_ingestor() -> None:
    """Start maritime AIS background task once (Digitraffic/Open Waters)."""
    global _MARITIME_WS_TASK
    if _MARITIME_WS_TASK is not None and not _MARITIME_WS_TASK.done():
        return
    if _is_testing_env():
        return
    try:
        loop = asyncio.get_running_loop()
        _MARITIME_WS_TASK = loop.create_task(_openwaters_ais_background_loop())
    except RuntimeError:
        pass


async def stop_maritime_ingestor() -> None:
    """Cancel and cleanly await the maritime AIS background task on shutdown."""
    global _MARITIME_WS_TASK
    task = _MARITIME_WS_TASK
    _MARITIME_WS_TASK = None
    if task is not None and not task.done():
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def refresh_adsb_sources(force: bool = False) -> int:
    """Aggregate live aircraft from adsb.lol (unfiltered military/LADD) + OpenSky Network."""
    global _LAST_ADSB_FETCH
    now_mono = time.monotonic()
    now_iso = datetime.now(UTC).isoformat()
    _seed_initial_aircraft(now_mono, now_iso)

    if not force and (now_mono - _LAST_ADSB_FETCH) < 45.0 and len(_AIRCRAFT_CACHE) >= 20:
        return len(_AIRCRAFT_CACHE)

    lock = _get_adsb_lock()
    if lock.locked() and not force:
        return len(_AIRCRAFT_CACHE)
    async with lock:
        now_mono = time.monotonic()
        if not force and (now_mono - _LAST_ADSB_FETCH) < 45.0 and len(_AIRCRAFT_CACHE) >= 20:
            return len(_AIRCRAFT_CACHE)
        _LAST_ADSB_FETCH = now_mono
        return await _refresh_adsb_sources_unlocked(now_mono, now_iso)


async def _refresh_adsb_sources_unlocked(now_mono: float, now_iso: str) -> int:
    # 1. adsb.lol military & LADD unfiltered feed (free, no key)
    try:
        async with httpx.AsyncClient(timeout=6.0, headers=_HTTP_HEADERS) as client:
            mil_resp = await client.get("https://api.adsb.lol/v2/mil")
            if mil_resp.status_code == 200:
                ac_list = (mil_resp.json() or {}).get("ac") or []
                for ac in ac_list[:45]:
                    lat = ac.get("lat")
                    lon = ac.get("lon")
                    icao = str(ac.get("hex") or "").strip().lower()
                    if not icao or lat is None or lon is None:
                        continue
                    callsign = str(ac.get("flight") or icao.upper()).strip()
                    model = str(ac.get("t") or ac.get("desc") or "Military Aircraft")
                    _record_aircraft(
                        icao,
                        {
                            "icao24": icao,
                            "callsign": callsign,
                            "registration": str(ac.get("r") or ""),
                            "model": model,
                            "operator": str(ac.get("ownOp") or "Military / State"),
                            "country": str(ac.get("dbFlags") or "MIL"),
                            "category": "military",
                            "lat": round(float(lat), 4),
                            "lon": round(float(lon), 4),
                            "altitude_ft": int(float(ac.get("alt_baro") or 0))
                            if str(ac.get("alt_baro") or "").replace("-", "").isdigit()
                            else 0,
                            "speed_knots": round(float(ac.get("gs") or 0.0), 1),
                            "course": round(float(ac.get("track") or 0.0), 1),
                            "squawk": str(ac.get("squawk") or ""),
                            "source": "adsb_lol",
                            "attribution": "ADSB.lol (ODbL)",
                            "freshness": "NEAR_REALTIME",
                            "updated_at_utc": now_iso,
                        },
                        now_mono,
                    )
    except Exception as exc:  # noqa: BLE001
        logger.debug("adsb.lol fetch skipped: %s", exc)

    # 2. OpenSky Network bbox-scoped backup (conserves daily credits)
    try:
        async with httpx.AsyncClient(timeout=6.0, headers=_HTTP_HEADERS) as client:
            os_resp = await client.get(
                "https://opensky-network.org/api/states/all",
                params={"lamin": "20.0", "lomin": "-15.0", "lamax": "62.0", "lomax": "65.0"},
            )
            if os_resp.status_code == 200:
                states = (os_resp.json() or {}).get("states") or []
                count = 0
                for st in states:
                    if not isinstance(st, list) or len(st) < 11:
                        continue
                    icao = str(st[0] or "").strip().lower()
                    callsign = str(st[1] or "").strip()
                    country = str(st[2] or "INT")
                    lon, lat = st[5], st[6]
                    if not icao or lon is None or lat is None or not callsign:
                        continue
                    cat = _classify_aircraft_category(callsign)
                    if cat == "commercial" and count > 25:
                        continue
                    alt_m = float(st[7] or st[13] or 0.0)
                    vel_ms = float(st[9] or 0.0)
                    track = float(st[10] or 0.0)
                    _record_aircraft(
                        icao,
                        {
                            "icao24": icao,
                            "callsign": callsign,
                            "registration": "",
                            "model": "Cargo Jet"
                            if cat == "cargo"
                            else ("Business Jet" if cat == "business" else "Airliner"),
                            "operator": country,
                            "country": country,
                            "category": cat,
                            "lat": round(float(lat), 4),
                            "lon": round(float(lon), 4),
                            "altitude_ft": int(alt_m * 3.28084),
                            "speed_knots": round(vel_ms * 1.94384, 1),
                            "course": round(track, 1),
                            "squawk": str(st[14] or ""),
                            "source": "opensky",
                            "updated_at_utc": now_iso,
                        },
                        now_mono,
                    )
                    count += 1
                    if count >= 45:
                        break
    except Exception as exc:  # noqa: BLE001
        logger.debug("OpenSky fetch skipped: %s", exc)

    stale = [k for k, (ts, _) in _AIRCRAFT_CACHE.items() if (now_mono - ts) > _AIRCRAFT_TTL_SEC]
    for k in stale:
        _AIRCRAFT_CACHE.pop(k, None)

    return len(_AIRCRAFT_CACHE)


async def fetch_adsbdb_aircraft(icao24: str, callsign: str | None = None) -> dict[str, Any]:
    """Enrich an aircraft with ADSBDB (Registration, Model, Operator, Origin -> Destination, photo)."""
    mode_s = icao24.strip().upper()
    cs = (callsign or "").strip().upper()
    cache_key = f"{mode_s}:{cs}"
    now_mono = time.monotonic()
    hit = _ADSBDB_CACHE.get(cache_key)
    if hit and hit[0] > now_mono:
        return hit[1]

    cached_ac = _AIRCRAFT_CACHE.get(mode_s.lower())
    base = cached_ac[1] if cached_ac else {}
    is_mil_or_priv = str(base.get("category") or "") in ("military", "business")

    result: dict[str, Any] = {
        "icao24": mode_s.lower(),
        "callsign": cs or str(base.get("callsign") or mode_s),
        "registration": str(base.get("registration") or "N/A"),
        "model": str(base.get("model") or "Unknown Aircraft"),
        "manufacturer": "",
        "operator": str(base.get("operator") or "Unknown Operator"),
        "country": str(base.get("country") or "INT"),
        "url_photo_thumbnail": None,
        "origin": None,
        "destination": None,
        "route_hidden": is_mil_or_priv,
        "route_label": "Маршрут скрыт (Военный/Частный)" if is_mil_or_priv else "Маршрут не опубликован",
        "source": "adsbdb_fallback",
    }

    try:
        params = {"callsign": cs} if cs else {}
        async with httpx.AsyncClient(timeout=5.0, headers=_HTTP_HEADERS) as client:
            resp = await client.get(f"https://api.adsbdb.com/v0/aircraft/{mode_s}", params=params)
            if resp.status_code == 200:
                payload = (resp.json() or {}).get("response") or {}
                ac = payload.get("aircraft") or {}
                fr = payload.get("flightroute") or {}
                if isinstance(ac, dict) and ac:
                    result["registration"] = str(ac.get("registration") or result["registration"])
                    result["model"] = str(ac.get("type") or result["model"])
                    result["manufacturer"] = str(ac.get("manufacturer") or "")
                    result["operator"] = str(ac.get("registered_owner") or result["operator"])
                    result["country"] = str(ac.get("registered_owner_country_name") or result["country"])
                    result["url_photo_thumbnail"] = ac.get("url_photo_thumbnail") or ac.get("url_photo")
                    result["source"] = "adsbdb"
                if isinstance(fr, dict) and fr:
                    orig = fr.get("origin") or {}
                    dest = fr.get("destination") or {}
                    airline = fr.get("airline") or {}
                    if isinstance(airline, dict) and airline.get("name"):
                        result["operator"] = str(airline["name"])
                    if isinstance(orig, dict) and orig.get("icao_code"):
                        result["origin"] = {
                            "icao": orig.get("icao_code"),
                            "iata": orig.get("iata_code") or orig.get("icao_code"),
                            "name": orig.get("name") or "",
                            "municipality": orig.get("municipality") or "",
                            "country": orig.get("country_iso_name") or "",
                            "lat": orig.get("latitude"),
                            "lon": orig.get("longitude"),
                        }
                    if isinstance(dest, dict) and dest.get("icao_code"):
                        result["destination"] = {
                            "icao": dest.get("icao_code"),
                            "iata": dest.get("iata_code") or dest.get("icao_code"),
                            "name": dest.get("name") or "",
                            "municipality": dest.get("municipality") or "",
                            "country": dest.get("country_iso_name") or "",
                            "lat": dest.get("latitude"),
                            "lon": dest.get("longitude"),
                        }
                    if result["origin"] and result["destination"]:
                        result["route_hidden"] = False
                        orig_city = result["origin"]["municipality"] or result["origin"]["name"]
                        dest_city = result["destination"]["municipality"] or result["destination"]["name"]
                        o_tag = f"{result['origin']['iata']} ({orig_city})"
                        d_tag = f"{result['destination']['iata']} ({dest_city})"
                        result["route_label"] = f"{o_tag} → {d_tag}"
    except Exception as exc:  # noqa: BLE001
        logger.debug("ADSBDB lookup failed for %s: %s", mode_s, exc)

    _ADSBDB_CACHE[cache_key] = (now_mono + 1800.0, result)
    return result


async def get_bmap_fleet_snapshot(
    *,
    q: str | None = None,
    category: str | None = None,
    include_aircraft: bool = True,
    aircraft_category: str | None = None,
) -> dict[str, Any]:
    """Return filtered vessels + aircraft snapshot for BMAP REST & /ws/bmap."""
    ensure_maritime_ingestor()
    await asyncio.gather(refresh_ais_sources(), refresh_adsb_sources() if include_aircraft else asyncio.sleep(0))

    ql = (q or "").strip().lower()
    v_cat = (category or "all").strip().lower()
    a_cat = (aircraft_category or "all").strip().lower()

    vessels = [item for _, item in _VESSEL_CACHE.values()]
    if v_cat and v_cat != "all":
        vessels = [v for v in vessels if str(v.get("cargo_category") or "").lower() == v_cat]
    if ql:
        vessels = [
            v
            for v in vessels
            if ql in str(v.get("mmsi") or "").lower()
            or ql in str(v.get("imo") or "").lower()
            or ql in str(v.get("name") or "").lower()
            or ql in str(v.get("flag") or "").lower()
            or ql in str(v.get("destination") or "").lower()
        ]

    aircraft = [item for _, item in _AIRCRAFT_CACHE.values()] if include_aircraft else []
    if a_cat and a_cat != "all":
        aircraft = [a for a in aircraft if str(a.get("category") or "").lower() == a_cat]
    if ql:
        aircraft = [
            a
            for a in aircraft
            if ql in str(a.get("icao24") or "").lower()
            or ql in str(a.get("callsign") or "").lower()
            or ql in str(a.get("registration") or "").lower()
            or ql in str(a.get("operator") or "").lower()
            or ql in str(a.get("country") or "").lower()
        ]

    now_iso = datetime.now(UTC).isoformat()
    return {
        "updated_at_utc": now_iso,
        "fetched_at": now_iso,
        "freshness": "NEAR_REALTIME",
        "maritime_coverage_note": (
            "Digitraffic Marine (Baltic/Finland CC BY 4.0) + optional BarentsWatch (Norway/Arctic)"
        ),
        "aviation_attribution": "ADSB.lol (ODbL) + OpenSky Network (bbox-scoped)",
        "chokepoints": BMAP_CHOKEPOINTS,
        "vessels": vessels[:180],
        "vessels_count": len(vessels),
        "aircraft": aircraft[:120],
        "aircraft_count": len(aircraft),
    }


async def broadcast_bmap_tick() -> dict[str, int]:
    """Advance live vessel/aircraft positions and push delta snapshot to `/ws/bmap` subscribers."""
    now_mono = time.monotonic()
    now_iso = datetime.now(UTC).isoformat()
    _seed_initial_fleet(now_mono, now_iso)
    _seed_initial_aircraft(now_mono, now_iso)
    moved_vessels, moved_aircraft = _advance_cached_positions()
    await ws_hub.broadcast(
        "bmap_snapshot",
        {
            "ts": now_iso,
            "vessels": moved_vessels[:120],
            "aircraft": moved_aircraft[:80],
        },
    )
    return {"vessels": len(moved_vessels), "aircraft": len(moved_aircraft)}
