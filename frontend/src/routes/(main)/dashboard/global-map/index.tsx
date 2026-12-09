import "maplibre-gl/dist/maplibre-gl.css";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  ArrowLeft,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CloudLightning,
  Compass,
  ExternalLink,
  Globe,
  Plane,
  Radio,
  Search,
  ShieldAlert,
  Ship,
  X,
} from "lucide-react";
import { setWorkerUrl } from "maplibre-gl";
import * as maplibregl from "maplibre-gl";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";

import { MapSkeleton, TerminalSkeleton } from "@/components/core";
import { BmapChunk8Overlay } from "@/components/institutional/BmapChunk8Overlay";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { isReducedMotionEnabled, observeResizeRaf } from "@/lib/motion";
import { useBmapStream } from "@/framework/use-bmap-stream";
import { useMarketListStream } from "@/framework/use-market-list-stream";
import { type LiveNewsItem, stripHtmlSafe, useNewsStream } from "@/framework/use-news-stream";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

// MapLibre v6 needs an explicit bundled worker URL in Vite production builds.
setWorkerUrl(maplibreWorkerUrl);

export const Route = createFileRoute("/(main)/dashboard/global-map/")({
  component: GlobalBmapPage,
});

interface Chokepoint {
  id: string;
  name: string;
  lon: number;
  lat: number;
  zoom: number;
  daily_transits?: number;
  change_pct?: number;
  status?: string;
}

interface WeatherStormItem {
  id: string;
  name: string;
  category: string;
  wind_kt: number;
  wave_m?: number;
  basin: string;
  energy_impact?: string;
  severity: "high" | "medium" | "low" | string;
  source: string;
  lat: number;
  lon: number;
  tickers?: string[];
}

const STORM_BASIN_COORDS: Array<{ match: string; lat: number; lon: number }> = [
  { match: "gulf", lat: 25.4, lon: -89.8 },
  { match: "мекс", lat: 25.4, lon: -89.8 },
  { match: "atlantic", lat: 22.5, lon: -66.0 },
  { match: "атлант", lat: 22.5, lon: -66.0 },
  { match: "caribbean", lat: 17.2, lon: -74.5 },
  { match: "кариб", lat: 17.2, lon: -74.5 },
  { match: "north sea", lat: 56.5, lon: 3.2 },
  { match: "северн", lat: 56.5, lon: 3.2 },
  { match: "pacific", lat: 18.0, lon: -115.0 },
  { match: "тих", lat: 18.0, lon: -115.0 },
  { match: "arabian", lat: 18.5, lon: 62.0 },
  { match: "hormuz", lat: 26.5, lon: 56.3 },
  { match: "ормуз", lat: 26.5, lon: 56.3 },
  { match: "red sea", lat: 16.0, lon: 41.5 },
  { match: "красн", lat: 16.0, lon: 41.5 },
  { match: "malacca", lat: 2.5, lon: 101.2 },
  { match: "малакк", lat: 2.5, lon: 101.2 },
  { match: "south china", lat: 14.5, lon: 114.0 },
];

function resolveStormCoords(name: string, basin: string, idx: number, lat?: number, lon?: number): { lat: number; lon: number } {
  if (typeof lat === "number" && typeof lon === "number" && Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0)) {
    return { lat, lon };
  }
  const hay = `${name} ${basin}`.toLowerCase();
  for (const entry of STORM_BASIN_COORDS) {
    if (hay.includes(entry.match)) {
      return { lat: entry.lat + (idx % 3) * 0.9, lon: entry.lon + (idx % 2) * 1.1 };
    }
  }
  return { lat: 24.0 + (idx % 4) * 3.0, lon: -72.0 + (idx % 3) * 6.0 };
}

interface VesselItem {
  mmsi: string;
  imo?: string;
  name: string;
  flag: string;
  cargo_type: string;
  cargo_category?: "oil" | "gas" | "cargo" | "military" | string;
  tonnage_dwt?: number;
  draught_m?: number;
  lat: number;
  lon: number;
  speed_knots: number;
  course: number;
  origin?: string;
  destination: string;
  eta?: string;
  chokepoint: string;
  track?: Array<[number, number]>;
  destination_coords?: [number, number] | null;
  linked_commodities?: string[];
  sanctioned?: boolean;
  shadow_fleet?: boolean;
  sanction_programs?: string[];
  sanction_owners?: string[];
  sanction_reason?: string;
  updated_at_utc: string;
}

interface AircraftItem {
  icao24: string;
  callsign: string;
  registration?: string;
  model?: string;
  operator?: string;
  country?: string;
  category: "military" | "business" | "cargo" | "commercial" | string;
  lat: number;
  lon: number;
  altitude_ft: number;
  speed_knots: number;
  course: number;
  squawk?: string;
  track?: Array<[number, number]>;
  linked_markets?: string[];
  updated_at_utc: string;
}

interface AdsbdbDetail {
  icao24: string;
  callsign: string;
  registration: string;
  model: string;
  manufacturer?: string;
  operator: string;
  country: string;
  url_photo_thumbnail?: string | null;
  origin?: { iata?: string; icao?: string; municipality?: string; name?: string; lat?: number; lon?: number } | null;
  destination?: { iata?: string; icao?: string; municipality?: string; name?: string; lat?: number; lon?: number } | null;
  route_hidden: boolean;
  route_label: string;
  source: string;
}

interface GdeltEventItem {
  id: string;
  title: string;
  category: string;
  lat: number;
  lon: number;
  severity: "high" | "medium" | "low" | string;
  url: string;
  domain: string;
}

interface MaritimeAlertItem {
  id: string;
  title: string;
  source: string;
  sentiment: string;
  published_at: string;
  affected_assets?: string[];
}

interface BmapResponse {
  updated_at_utc: string;
  chokepoints: Chokepoint[];
  vessels: VesselItem[];
  aircraft: AircraftItem[];
  alert_banner: MaritimeAlertItem | null;
  alerts?: MaritimeAlertItem[];
}

const DARK_STYLE = "https://tiles.openfreemap.org/styles/dark";
const LIGHT_STYLE = "https://tiles.openfreemap.org/styles/positron";

const VESSEL_CATEGORIES = [
  { id: "all", label: "Все" },
  { id: "oil", label: "Нефть" },
  { id: "gas", label: "Газ (LNG/LPG)" },
  { id: "cargo", label: "Груз" },
  { id: "military", label: "Военные / Патруль" },
] as const;

const AIRCRAFT_CATEGORIES = [
  { id: "all", label: "Все борта" },
  { id: "military", label: "Военные / Разведка" },
  { id: "business", label: "Бизнес-джеты" },
  { id: "cargo", label: "Грузовая (Cargo)" },
] as const;

function vesselColor(cat?: string, cargoType?: string): string {
  const c = (cat || cargoType || "").toLowerCase();
  if (c === "oil" || c.includes("tanker") || c.includes("crude")) return "#F59E0B";
  if (c === "gas" || c.includes("lng") || c.includes("lpg")) return "#38BDF8";
  if (c === "military" || c.includes("naval") || c.includes("patrol")) return "#EF4444";
  return "#94A3B8";
}

function aircraftColor(cat?: string): string {
  if (cat === "military") return "#EF4444";
  if (cat === "business") return "#A855F7";
  if (cat === "cargo") return "#10B981";
  return "#38BDF8";
}

const TRACK_SRC_ID = "bmap-active-track-src";
const TRACK_LAYER_ID = "bmap-active-track-layer";
const ROUTE_SRC_ID = "bmap-active-route-src";
const ROUTE_LAYER_ID = "bmap-active-route-layer";

function GlobalBmapPage() {
  const navigate = useNavigate();
  const isDark = usePreferencesStore((s) => s.resolvedThemeMode) !== "light";

  const [chokepoints, setChokepoints] = useState<Chokepoint[]>([]);
  const [weatherStorms, setWeatherStorms] = useState<WeatherStormItem[]>([]);
  const [vessels, setVessels] = useState<VesselItem[]>([]);
  const [aircraft, setAircraft] = useState<AircraftItem[]>([]);
  const [gdeltEvents, setGdeltEvents] = useState<GdeltEventItem[]>([]);
  const [alerts, setAlerts] = useState<MaritimeAlertItem[]>([]);

  const initialDeepLink = useMemo(() => {
    if (typeof window === "undefined") return { layer: "", focus: "", from: "", q: "" };
    const sp = new URLSearchParams(window.location.search);
    return {
      layer: (sp.get("layer") || "").toLowerCase(),
      focus: (sp.get("focus") || "").trim(),
      from: (sp.get("from") || "").toLowerCase(),
      q: (sp.get("q") || "").trim(),
    };
  }, []);

  const [activeChokepoint, setActiveChokepoint] = useState<string>("all");
  const [vesselCategory, setVesselCategory] = useState<string>("all");
  const [aircraftCategory, setAircraftCategory] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState<string>(initialDeepLink.q);

  const [selectedVessel, setSelectedVessel] = useState<VesselItem | null>(null);
  const [selectedAircraft, setSelectedAircraft] = useState<AircraftItem | null>(null);
  const [adsbdbDetail, setAdsbdbDetail] = useState<AdsbdbDetail | null>(null);
  const [adsbdbLoading, setAdsbdbLoading] = useState(false);
  const [selectedGdelt, setSelectedGdelt] = useState<GdeltEventItem | null>(null);
  const [selectedChokepoint, setSelectedChokepoint] = useState<Chokepoint | null>(null);
  const [selectedStorm, setSelectedStorm] = useState<WeatherStormItem | null>(null);

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<"alerts" | "vessels" | "aircraft" | "details">("vessels");
  const [alertsExpanded, setAlertsExpanded] = useState(true);
  const [bmapLoading, setBmapLoading] = useState(true);

  // Layer toggles
  const [showVessels, setShowVessels] = useState(true);
  const [showAircraft, setShowAircraft] = useState(false);
  const [showGdelt, setShowGdelt] = useState(true);
  const [showChokepoints, setShowChokepoints] = useState(true);
  const [showWeather, setShowWeather] = useState(true);

  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const markersRef = useRef<maplibregl.Marker[]>([]);
  const deepLinkAppliedRef = useRef(false);

  // Esc key closes selected detail item in BMAP inspector
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
        if (selectedVessel || selectedAircraft || selectedGdelt || selectedChokepoint || selectedStorm) {
          event.preventDefault();
          setSelectedVessel(null);
          setSelectedAircraft(null);
          setSelectedGdelt(null);
          setSelectedChokepoint(null);
          setSelectedStorm(null);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedVessel, selectedAircraft, selectedGdelt, selectedChokepoint, selectedStorm]);

  // Initial snapshot load (BMAP + GDELT + Commodities PortWatch/NOAA storms)
  useEffect(() => {
    setBmapLoading(true);
    Promise.allSettled([
      apiRequest<BmapResponse>("/institutional/bmap?include_aircraft=true"),
      apiRequest<{
        portwatch?: { chokepoints?: Array<{ id?: string; name: string; daily_transits?: number; change_pct?: number; status?: string }> };
        weather_nhc?: {
          storms?: Array<{
            id?: string;
            name: string;
            category?: string;
            classification?: string;
            wind_kt?: number;
            wave_m?: number;
            basin?: string;
            energy_impact?: string;
            severity?: string;
            source?: string;
            lat?: number;
            lon?: number;
            tickers?: string[];
          }>;
          noaa_nhc_storms?: Array<{ id?: string; name: string; classification?: string; intensity_kt?: number; basin?: string; lat?: number; lon?: number }>;
          hubs?: Array<{ id: string; name: string; basin?: string; wind_kmh?: number; wave_m?: number; anomaly?: string; severity?: string; lat?: number; lon?: number }>;
        };
      }>("/pro-analytics/commodities/desk"),
    ])
      .then(([bmapRes, deskRes]) => {
        const rawChokepoints = bmapRes.status === "fulfilled" ? (bmapRes.value.chokepoints || []) : [];
        if (bmapRes.status === "fulfilled") {
          setVessels(bmapRes.value.vessels || []);
          setAircraft(bmapRes.value.aircraft || []);
          setAlerts(bmapRes.value.alerts || (bmapRes.value.alert_banner ? [bmapRes.value.alert_banner] : []));
        } else {
          notify.error("Ошибка загрузки BMAP", bmapRes.reason instanceof Error ? bmapRes.reason.message : String(bmapRes.reason));
        }

        const pwList = deskRes.status === "fulfilled" ? (deskRes.value?.portwatch?.chokepoints ?? []) : [];
        const enrichedChokepoints = rawChokepoints.map((cp) => {
          const match = pwList.find((p) => {
            const pid = (p.id || "").toLowerCase();
            const pname = (p.name || "").toLowerCase();
            const cid = cp.id.toLowerCase();
            const cname = cp.name.toLowerCase();
            return (pid && pid === cid) || pname.includes(cname) || cname.includes(pname) || pname.includes(cid);
          });
          return match
            ? {
                ...cp,
                daily_transits: match.daily_transits,
                change_pct: match.change_pct,
                status: match.status,
              }
            : cp;
        });
        setChokepoints(enrichedChokepoints);

        if (deskRes.status === "fulfilled" && deskRes.value?.weather_nhc) {
          const w = deskRes.value.weather_nhc;
          const rawStorms = w.storms ?? [];
          const fallbackNhc = (w.noaa_nhc_storms ?? []).map((s, i) => ({
            id: s.id ?? `nhc-${i}`,
            name: s.name,
            category: s.classification ?? "NOAA NHC",
            wind_kt: s.intensity_kt ?? 0,
            basin: s.basin ?? "Атлантика / Мекс. залив",
            energy_impact: "Активная тропическая система NOAA NHC",
            severity: "high",
            source: "NOAA NHC",
            lat: s.lat,
            lon: s.lon,
          }));
          const fallbackHubs = (w.hubs ?? []).map((h) => ({
            id: `hub-${h.id}`,
            name: h.name,
            category: h.severity === "high" ? "Шторм" : "Морской мониторинг",
            wind_kt: Math.round((h.wind_kmh ?? 0) * 0.54),
            wave_m: h.wave_m,
            basin: h.basin ?? h.name,
            energy_impact: h.anomaly,
            severity: h.severity ?? "medium",
            source: "Open-Meteo Marine",
            lat: h.lat,
            lon: h.lon,
          }));
          const combined = rawStorms.length > 0 ? rawStorms : [...fallbackNhc, ...fallbackHubs];
          setWeatherStorms(
            combined.map((st, idx) => {
              const coords = resolveStormCoords(st.name, st.basin ?? "", idx, st.lat, st.lon);
              return {
                id: st.id ?? `storm-${idx}`,
                name: st.name,
                category: st.category ?? ("classification" in st ? st.classification : undefined) ?? "Шторм",
                wind_kt: st.wind_kt ?? 0,
                wave_m: "wave_m" in st ? st.wave_m : undefined,
                basin: st.basin ?? "Океан",
                energy_impact: st.energy_impact,
                severity: st.severity ?? "medium",
                source: st.source ?? "NOAA NHC",
                lat: coords.lat,
                lon: coords.lon,
                tickers: "tickers" in st ? st.tickers : undefined,
              };
            }),
          );
        }
      })
      .finally(() => {
        setBmapLoading(false);
      });

    apiRequest<{ items: GdeltEventItem[] }>("/pro/bmap/gdelt")
      .then((res) => setGdeltEvents(res.items || []))
      .catch(() => {
        // non-blocking
      });
  }, []);

  // Auto-apply deep-link (?layer=chokepoints|weather&focus=<id>&from=commodities)
  useEffect(() => {
    if (deepLinkAppliedRef.current) return;
    if (!initialDeepLink.focus && !initialDeepLink.layer) return;
    if (bmapLoading) return;

    if (initialDeepLink.layer === "weather") {
      setShowWeather(true);
    } else if (initialDeepLink.layer === "chokepoints" || initialDeepLink.layer === "maritime") {
      setShowChokepoints(true);
      setShowVessels(true);
    }

    const focusLow = initialDeepLink.focus.toLowerCase();
    if (focusLow) {
      if (initialDeepLink.layer === "weather") {
        const matchedStorm = weatherStorms.find(
          (st) => st.id.toLowerCase() === focusLow || st.name.toLowerCase().includes(focusLow) || focusLow.includes(st.name.toLowerCase()),
        );
        if (matchedStorm) {
          deepLinkAppliedRef.current = true;
          setSelectedVessel(null);
          setSelectedAircraft(null);
          setSelectedGdelt(null);
          setSelectedChokepoint(null);
          setSelectedStorm(matchedStorm);
          setInspectorTab("details");
          setSidebarOpen(true);
          window.setTimeout(() => {
            mapRef.current?.flyTo({ center: [matchedStorm.lon, matchedStorm.lat], zoom: 5.2, duration: isReducedMotionEnabled() ? 0 : 950 });
          }, 250);
          return;
        }
      }

      const matchedCp = chokepoints.find(
        (cp) => cp.id.toLowerCase() === focusLow || cp.name.toLowerCase().includes(focusLow) || focusLow.includes(cp.name.toLowerCase()),
      );
      if (matchedCp) {
        deepLinkAppliedRef.current = true;
        setActiveChokepoint(matchedCp.id);
        setSelectedVessel(null);
        setSelectedAircraft(null);
        setSelectedGdelt(null);
        setSelectedStorm(null);
        setSelectedChokepoint(matchedCp);
        setInspectorTab("details");
        setSidebarOpen(true);
        window.setTimeout(() => {
          mapRef.current?.flyTo({ center: [matchedCp.lon, matchedCp.lat], zoom: matchedCp.zoom || 6, duration: isReducedMotionEnabled() ? 0 : 950 });
        }, 250);
      }
    } else {
      deepLinkAppliedRef.current = true;
    }
  }, [bmapLoading, chokepoints, weatherStorms, initialDeepLink]);

  // Dedicated /ws/bmap real-time vessel & aircraft coordinate deltas (auto-unsubscribes on unmount)
  useBmapStream(
    useCallback((delta) => {
      if (Array.isArray(delta.vessels) && delta.vessels.length > 0) {
        const incomingMap = new Map<string, VesselItem>();
        for (const raw of delta.vessels) {
          const v = raw as unknown as VesselItem;
          if (v.mmsi) incomingMap.set(v.mmsi, v);
        }
        setVessels((prev) => {
          const next = prev.map((item) => incomingMap.get(item.mmsi) ?? item);
          const existingIds = new Set(prev.map((x) => x.mmsi));
          for (const [mmsi, v] of incomingMap) {
            if (!existingIds.has(mmsi)) next.push(v);
          }
          return next;
        });
        setSelectedVessel((cur) => (cur && incomingMap.has(cur.mmsi) ? incomingMap.get(cur.mmsi)! : cur));
      }
      if (Array.isArray(delta.aircraft) && delta.aircraft.length > 0) {
        const acMap = new Map<string, AircraftItem>();
        for (const raw of delta.aircraft) {
          const a = raw as unknown as AircraftItem;
          if (a.icao24) acMap.set(a.icao24, a);
        }
        setAircraft((prev) => {
          const next = prev.map((item) => acMap.get(item.icao24) ?? item);
          const existingIds = new Set(prev.map((x) => x.icao24));
          for (const [icao, a] of acMap) {
            if (!existingIds.has(icao)) next.push(a);
          }
          return next;
        });
        setSelectedAircraft((cur) => (cur && acMap.has(cur.icao24) ? acMap.get(cur.icao24)! : cur));
      }
    }, []),
  );

  // Subscribe to /ws/news for live High-Impact maritime/geopolitical alerts inside right sidebar
  useNewsStream(
    useCallback((item: LiveNewsItem) => {
      const tl = item.title.toLowerCase();
      const kws = ["oil", "eia", "opec", "hormuz", "red sea", "suez", "tanker", "lng", "shipping", "brent", "wti", "нефт"];
      if (kws.some((k) => tl.includes(k))) {
        setAlerts((prev) => {
          if (prev.some((x) => x.id === item.id)) return prev;
          return [
            {
              id: item.id,
              title: stripHtmlSafe(item.title),
              source: item.source,
              sentiment: item.sentiment,
              published_at: item.published_at,
              affected_assets: item.affected_assets,
            },
            ...prev,
          ].slice(0, 15);
        });
      }
    }, []),
  );

  // Fetch ADSBDB enrichment whenever an aircraft is selected
  useEffect(() => {
    if (!selectedAircraft) {
      setAdsbdbDetail(null);
      return;
    }
    let alive = true;
    setAdsbdbLoading(true);
    const qs = selectedAircraft.callsign ? `?callsign=${encodeURIComponent(selectedAircraft.callsign)}` : "";
    apiRequest<AdsbdbDetail>(`/institutional/bmap/aircraft/${encodeURIComponent(selectedAircraft.icao24)}${qs}`)
      .then((res) => {
        if (alive) setAdsbdbDetail(res);
      })
      .catch(() => {
        if (alive) setAdsbdbDetail(null);
      })
      .finally(() => {
        if (alive) setAdsbdbLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [selectedAircraft?.icao24, selectedAircraft?.callsign]);

  // Filtered vessels & aircraft
  const filteredVessels = useMemo(() => {
    const ql = searchQuery.trim().toLowerCase();
    return vessels.filter((v) => {
      if (activeChokepoint !== "all" && v.chokepoint !== activeChokepoint) return false;
      if (vesselCategory !== "all" && (v.cargo_category || "cargo") !== vesselCategory) return false;
      if (ql) {
        const hit =
          v.mmsi.toLowerCase().includes(ql) ||
          (v.imo || "").toLowerCase().includes(ql) ||
          v.name.toLowerCase().includes(ql) ||
          v.flag.toLowerCase().includes(ql) ||
          v.destination.toLowerCase().includes(ql);
        if (!hit) return false;
      }
      return true;
    });
  }, [vessels, activeChokepoint, vesselCategory, searchQuery]);

  const filteredAircraft = useMemo(() => {
    const ql = searchQuery.trim().toLowerCase();
    return aircraft.filter((a) => {
      if (aircraftCategory !== "all" && a.category !== aircraftCategory) return false;
      if (ql) {
        const hit =
          a.icao24.toLowerCase().includes(ql) ||
          a.callsign.toLowerCase().includes(ql) ||
          (a.registration || "").toLowerCase().includes(ql) ||
          (a.operator || "").toLowerCase().includes(ql) ||
          (a.country || "").toLowerCase().includes(ql);
        if (!hit) return false;
      }
      return true;
    });
  }, [aircraft, aircraftCategory, searchQuery]);

  // Helper to sync GeoJSON track & route line on MapLibre canvas (safe across theme switches)
  const syncTrackAndRouteLayers = useCallback(
    (map: maplibregl.Map) => {
      if (!map.isStyleLoaded()) return;

      const trackCoords: Array<[number, number]> =
        selectedVessel?.track && selectedVessel.track.length >= 2
          ? selectedVessel.track
          : selectedAircraft?.track && selectedAircraft.track.length >= 2
            ? selectedAircraft.track
            : [];

      const routeCoords: Array<[number, number]> = [];
      if (selectedVessel?.destination_coords) {
        const start: [number, number] = [selectedVessel.lon, selectedVessel.lat];
        const end: [number, number] = selectedVessel.destination_coords;
        // Strict ocean-only maritime graph (lon, lat) avoiding India, Sri Lanka, Vietnam, and China land masses
        const SEA_NODES: Record<string, [number, number]> = {
          us_east: [-73.0, 39.0],
          panama_atl: [-79.9, 9.35],
          panama_pac: [-79.5, 8.9],
          n_atl: [-35.0, 42.0],
          channel: [-2.0, 49.8],
          biscay: [-9.0, 43.0],
          gibraltar: [-5.6, 35.95],
          med_mid: [14.5, 35.5],
          bosporus: [29.0, 41.15],
          suez_n: [32.35, 31.25],
          suez_s: [32.55, 29.95],
          red_mid: [38.5, 21.0],
          bab: [43.3, 12.6],
          aden: [50.5, 12.8],
          socotra: [57.5, 14.5],
          oman: [60.2, 23.0],
          hormuz: [56.4, 26.2],
          cape: [18.4, -34.4],
          mozambique: [41.5, -18.0],
          india_sw: [75.5, 6.8],
          srilanka_s: [80.5, 5.5],
          andaman: [94.8, 6.2],
          malacca_n: [99.8, 4.0],
          malacca_s: [101.8, 2.2],
          singapore: [103.85, 1.2],
          scs_s: [106.8, 3.8],
          vietnam_e1: [111.5, 10.5],
          vietnam_e2: [115.5, 18.0],
          taiwan_s: [119.5, 24.0],
          ecs: [124.5, 30.5],
          korea: [129.0, 34.5],
        };
        const SEA_EDGES: Array<[string, string]> = [
          ["us_east", "n_atl"], ["us_east", "panama_atl"], ["panama_atl", "panama_pac"],
          ["n_atl", "channel"], ["n_atl", "biscay"], ["channel", "biscay"],
          ["biscay", "gibraltar"], ["biscay", "cape"],
          ["gibraltar", "med_mid"], ["med_mid", "bosporus"], ["med_mid", "suez_n"],
          ["suez_n", "suez_s"], ["suez_s", "red_mid"], ["red_mid", "bab"],
          ["bab", "aden"], ["aden", "socotra"], ["socotra", "oman"], ["oman", "hormuz"],
          ["cape", "mozambique"], ["mozambique", "socotra"], ["cape", "srilanka_s"],
          ["socotra", "india_sw"], ["oman", "india_sw"], ["india_sw", "srilanka_s"],
          ["srilanka_s", "andaman"], ["andaman", "malacca_n"], ["malacca_n", "malacca_s"],
          ["malacca_s", "singapore"], ["singapore", "scs_s"], ["scs_s", "vietnam_e1"],
          ["vietnam_e1", "vietnam_e2"], ["vietnam_e2", "taiwan_s"],
          ["taiwan_s", "ecs"], ["ecs", "korea"],
        ];
        const dist = (a: [number, number], b: [number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1]);
        const direct = dist(start, end);
        if (direct <= 8) {
          routeCoords.push(start, end);
        } else {
          const adj: Record<string, Array<{ to: string; w: number }>> = {};
          for (const k of Object.keys(SEA_NODES)) adj[k] = [];
          for (const [u, v] of SEA_EDGES) {
            const w = dist(SEA_NODES[u], SEA_NODES[v]);
            adj[u].push({ to: v, w });
            adj[v].push({ to: u, w });
          }
          const nearest = (pt: [number, number]) => {
            let bestKey = "singapore";
            let bestD = Infinity;
            for (const [k, coord] of Object.entries(SEA_NODES)) {
              const d = dist(pt, coord);
              if (d < bestD) {
                bestD = d;
                bestKey = k;
              }
            }
            return bestKey;
          };
          const sNode = nearest(start);
          const eNode = nearest(end);
          const dMap: Record<string, number> = {};
          const prev: Record<string, string | null> = {};
          const unvisited = new Set(Object.keys(SEA_NODES));
          for (const k of unvisited) {
            dMap[k] = Infinity;
            prev[k] = null;
          }
          dMap[sNode] = 0;
          while (unvisited.size > 0) {
            let cur: string | null = null;
            let best = Infinity;
            for (const k of unvisited) {
              if (dMap[k] < best) {
                best = dMap[k];
                cur = k;
              }
            }
            if (!cur || cur === eNode || best === Infinity) break;
            unvisited.delete(cur);
            for (const nb of adj[cur]) {
              if (!unvisited.has(nb.to)) continue;
              const alt = dMap[cur] + nb.w;
              if (alt < dMap[nb.to]) {
                dMap[nb.to] = alt;
                prev[nb.to] = cur;
              }
            }
          }
          const pathKeys: string[] = [];
          let step: string | null = eNode;
          while (step) {
            pathKeys.unshift(step);
            step = prev[step];
          }
          routeCoords.push(start, ...pathKeys.map((k) => SEA_NODES[k]), end);
        }
      } else if (
        selectedAircraft &&
        adsbdbDetail?.origin?.lon != null &&
        adsbdbDetail?.origin?.lat != null &&
        adsbdbDetail?.destination?.lon != null &&
        adsbdbDetail?.destination?.lat != null
      ) {
        routeCoords.push(
          [adsbdbDetail.origin.lon, adsbdbDetail.origin.lat],
          [selectedAircraft.lon, selectedAircraft.lat],
          [adsbdbDetail.destination.lon, adsbdbDetail.destination.lat],
        );
      }

      const ALL_TRACKS_SRC_ID = "bmap-all-tracks-src";
      const ALL_TRACKS_LAYER_ID = "bmap-all-tracks-layer";

      // Build live route polylines for all visible AIS ships & OpenSky aircraft
      const liveTrackFeatures: Array<{
        type: "Feature";
        properties: { kind: "ship" | "aircraft" };
        geometry: { type: "LineString"; coordinates: Array<[number, number]> };
      }> = [];

      const sanitizeCoords = (pts: Array<[number, number]>): Array<[number, number]> =>
        pts.filter(
          (p) =>
            Array.isArray(p) &&
            p.length >= 2 &&
            Number.isFinite(p[0]) &&
            Number.isFinite(p[1]) &&
            Math.abs(p[0]) <= 180 &&
            Math.abs(p[1]) <= 90,
        );

      const projectVector = (lon: number, lat: number, courseDeg: number, distDeg: number): [number, number] => {
        const rad = ((courseDeg || 0) * Math.PI) / 180;
        const dLat = Math.cos(rad) * distDeg;
        const dLon = (Math.sin(rad) * distDeg) / Math.max(0.25, Math.cos((lat * Math.PI) / 180));
        return [Math.max(-180, Math.min(180, lon + dLon)), Math.max(-85, Math.min(85, lat + dLat))];
      };

      if (showVessels) {
        for (const v of filteredVessels) {
          const pts = v.track && v.track.length >= 2 ? sanitizeCoords(v.track) : [];
          if (pts.length >= 2) {
            liveTrackFeatures.push({
              type: "Feature",
              properties: { kind: "ship" },
              geometry: { type: "LineString", coordinates: pts },
            });
          } else if (Number.isFinite(v.lon) && Number.isFinite(v.lat)) {
            const tail = projectVector(v.lon, v.lat, (v.course ?? 0) + 180, 0.9);
            const head = projectVector(v.lon, v.lat, v.course ?? 0, 1.4);
            liveTrackFeatures.push({
              type: "Feature",
              properties: { kind: "ship" },
              geometry: { type: "LineString", coordinates: [tail, [v.lon, v.lat], head] },
            });
          }
        }
      }

      if (showAircraft) {
        for (const a of filteredAircraft) {
          const pts = a.track && a.track.length >= 2 ? sanitizeCoords(a.track) : [];
          if (pts.length >= 2) {
            liveTrackFeatures.push({
              type: "Feature",
              properties: { kind: "aircraft" },
              geometry: { type: "LineString", coordinates: pts },
            });
          } else if (Number.isFinite(a.lon) && Number.isFinite(a.lat)) {
            const tail = projectVector(a.lon, a.lat, (a.course ?? 0) + 180, 1.6);
            const head = projectVector(a.lon, a.lat, a.course ?? 0, 2.2);
            liveTrackFeatures.push({
              type: "Feature",
              properties: { kind: "aircraft" },
              geometry: { type: "LineString", coordinates: [tail, [a.lon, a.lat], head] },
            });
          }
        }
      }

      const allTracksGeo = {
        type: "FeatureCollection" as const,
        features: liveTrackFeatures,
      };

      const existingAllSrc = map.getSource(ALL_TRACKS_SRC_ID) as maplibregl.GeoJSONSource | undefined;
      if (existingAllSrc) {
        existingAllSrc.setData(allTracksGeo);
      } else {
        map.addSource(ALL_TRACKS_SRC_ID, { type: "geojson", data: allTracksGeo });
        map.addLayer({
          id: ALL_TRACKS_LAYER_ID,
          type: "line",
          source: ALL_TRACKS_SRC_ID,
          paint: {
            "line-color": ["match", ["get", "kind"], "aircraft", "#A855F7", "#F59E0B"],
            "line-width": 1.6,
            "line-opacity": 0.55,
            "line-dasharray": [2, 2],
          },
        });
      }

      const trackGeo = {
        type: "FeatureCollection" as const,
        features:
          trackCoords.length >= 2
            ? [{ type: "Feature" as const, properties: {}, geometry: { type: "LineString" as const, coordinates: sanitizeCoords(trackCoords) } }]
            : [],
      };
      const routeGeo = {
        type: "FeatureCollection" as const,
        features:
          routeCoords.length >= 2
            ? [{ type: "Feature" as const, properties: {}, geometry: { type: "LineString" as const, coordinates: sanitizeCoords(routeCoords) } }]
            : [],
      };

      const existingTrackSrc = map.getSource(TRACK_SRC_ID) as maplibregl.GeoJSONSource | undefined;
      if (existingTrackSrc) {
        existingTrackSrc.setData(trackGeo);
      } else {
        map.addSource(TRACK_SRC_ID, { type: "geojson", data: trackGeo });
        map.addLayer({
          id: TRACK_LAYER_ID,
          type: "line",
          source: TRACK_SRC_ID,
          paint: {
            "line-color": selectedAircraft ? "#A855F7" : "#F59E0B",
            "line-width": 2.5,
            "line-opacity": 0.9,
          },
        });
      }

      const existingRouteSrc = map.getSource(ROUTE_SRC_ID) as maplibregl.GeoJSONSource | undefined;
      if (existingRouteSrc) {
        existingRouteSrc.setData(routeGeo);
      } else {
        map.addSource(ROUTE_SRC_ID, { type: "geojson", data: routeGeo });
        map.addLayer({
          id: ROUTE_LAYER_ID,
          type: "line",
          source: ROUTE_SRC_ID,
          paint: {
            "line-color": "#38BDF8",
            "line-width": 2,
            "line-dasharray": [3, 2],
            "line-opacity": 0.85,
          },
        });
      }
    },
    [selectedVessel, selectedAircraft, adsbdbDetail, showVessels, showAircraft, filteredVessels, filteredAircraft],
  );

  const prevIsDarkRef = useRef(isDark);

  // Initialize MapLibre GL JS canvas
  useEffect(() => {
    const el = mapContainerRef.current;
    if (!el) return;

    const map = new maplibregl.Map({
      container: el,
      style: isDark ? DARK_STYLE : LIGHT_STYLE,
      center: [24, 24],
      zoom: 2.0,
      attributionControl: false,
    });
    map.addControl(new maplibregl.NavigationControl({ showCompass: true }), "bottom-left");
    mapRef.current = map;

    const stopResize = observeResizeRaf(el, () => map.resize());

    return () => {
      stopResize();
      for (const mk of markersRef.current) mk.remove();
      markersRef.current = [];
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Switch OpenFreeMap dark <-> positron seamlessly on theme toggle & re-attach track/route layers
  useEffect(() => {
    if (prevIsDarkRef.current === isDark) return;
    prevIsDarkRef.current = isDark;
    const map = mapRef.current;
    if (!map) return;
    map.setStyle(isDark ? DARK_STYLE : LIGHT_STYLE);
    const onStyleLoad = () => syncTrackAndRouteLayers(map);
    map.once("style.load", onStyleLoad);
    return () => {
      map.off("style.load", onStyleLoad);
    };
  }, [isDark, syncTrackAndRouteLayers]);

  // Update GeoJSON track & route whenever data or selection changes
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (map.isStyleLoaded()) {
      syncTrackAndRouteLayers(map);
    } else {
      map.once("load", () => syncTrackAndRouteLayers(map));
    }
  }, [syncTrackAndRouteLayers]);

  // Render AIS Vessels + ADS-B Aircraft + GDELT + Chokepoint markers
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    for (const mk of markersRef.current) mk.remove();
    markersRef.current = [];

    if (showChokepoints && chokepoints.length > 0) {
      for (const cp of chokepoints) {
        const dev = cp.change_pct ?? 0;
        const isCritical = dev <= -15 || /крит|blocked|high|disrupt/i.test(cp.status || "");
        const isWarn = isCritical || dev <= -5 || /огранич|delay|warn|medium/i.test(cp.status || "");
        const isSel = selectedChokepoint?.id === cp.id || activeChokepoint === cp.id;
        const ringColor = isCritical ? "#EF4444" : isWarn ? "#F59E0B" : "#3B82F6";
        const bgColor = isCritical
          ? "rgba(239,68,68,0.22)"
          : isWarn
            ? "rgba(245,158,11,0.20)"
            : "rgba(59,130,246,0.16)";
        const threatLabel = isCritical ? "КРИТИЧЕСКАЯ УГРОЗА" : isWarn ? "ПРЕДУПРЕЖДЕНИЕ" : "НОРМА";

        const wrap = document.createElement("button");
        wrap.type = "button";
        wrap.title = `Пролив: ${cp.name} · Статус: ${threatLabel}${cp.daily_transits != null ? ` · Транзит: ${cp.daily_transits}/д` : ""}${cp.change_pct != null ? ` (${cp.change_pct >= 0 ? "+" : ""}${cp.change_pct.toFixed(1)}%)` : ""}`;
        wrap.style.display = "flex";
        wrap.style.flexDirection = "column";
        wrap.style.alignItems = "center";
        wrap.style.background = "transparent";
        wrap.style.border = "none";
        wrap.style.padding = "0";
        wrap.style.cursor = "pointer";

        const ringSize = isCritical || isSel ? 28 : isWarn ? 24 : 18;
        const badgeHtml =
          isWarn || isSel
            ? `<span style="margin-top:2px;padding:1px 4px;border-radius:2px;border:1px solid ${ringColor};background:${isDark ? "#0B0E14" : "#FFFFFF"};color:${ringColor};font-family:'IBM Plex Mono',monospace;font-size:9px;font-weight:700;line-height:1.1;white-space:nowrap;">${cp.name.slice(0, 12)}${cp.change_pct != null ? ` ${cp.change_pct >= 0 ? "+" : ""}${cp.change_pct.toFixed(0)}%` : ""}</span>`
            : "";
        wrap.innerHTML = `<span style="width:${ringSize}px;height:${ringSize}px;border-radius:9999px;border:${isSel ? "2.5px solid" : "2px dashed"} ${ringColor};background:${bgColor};display:flex;align-items:center;justify-content:center;"><span style="width:6px;height:6px;border-radius:9999px;background:${ringColor};"></span></span>${badgeHtml}`;

        wrap.onclick = () => {
          setSelectedVessel(null);
          setSelectedAircraft(null);
          setSelectedGdelt(null);
          setSelectedStorm(null);
          setSelectedChokepoint(cp);
          setInspectorTab("details");
          setSidebarOpen(true);
          flyToChokepoint(cp);
        };
        markersRef.current.push(new maplibregl.Marker({ element: wrap }).setLngLat([cp.lon, cp.lat]).addTo(map));
      }
    }

    if (showWeather && weatherStorms.length > 0) {
      for (const st of weatherStorms) {
        const isHigh = st.severity === "high";
        const isSel = selectedStorm?.id === st.id;
        const color = isHigh ? "#EF4444" : st.severity === "medium" ? "#F59E0B" : "#38BDF8";
        const zoneBg = isHigh ? "rgba(239,68,68,0.22)" : "rgba(245,158,11,0.18)";
        const threatText = isHigh ? "ВЫСОКАЯ ОПАСНОСТЬ" : st.severity === "medium" ? "ШТОРМОВОЕ ПРЕДУПРЕЖДЕНИЕ" : "МОНИТОРИНГ";

        const el = document.createElement("button");
        el.type = "button";
        el.title = `[${st.source}] ${st.name} (${st.category}) · ${threatText}${st.wind_kt > 0 ? ` · Ветер ${st.wind_kt} kt` : ""}${st.wave_m ? ` · Волна ${st.wave_m.toFixed(1)}м` : ""}`;
        el.style.display = "flex";
        el.style.flexDirection = "column";
        el.style.alignItems = "center";
        el.style.background = "transparent";
        el.style.border = "none";
        el.style.padding = "0";
        el.style.cursor = "pointer";

        const outerSize = isHigh || isSel ? 34 : 26;
        const outerRing = document.createElement("span");
        outerRing.style.cssText = `width:${outerSize}px;height:${outerSize}px;border-radius:9999px;border:${isSel ? "2.5px" : "2px"} solid ${color};background:${zoneBg};display:flex;align-items:center;justify-content:center;`;
        const innerDot = document.createElement("span");
        innerDot.style.cssText = `width:12px;height:12px;border-radius:9999px;background:${color};border:1.5px solid #FFFFFF;`;
        outerRing.appendChild(innerDot);

        const labelSpan = document.createElement("span");
        labelSpan.style.cssText = `margin-top:2px;padding:1px 4px;border-radius:2px;border:1px solid ${color};background:${isDark ? "#0B0E14" : "#FFFFFF"};color:${color};font-family:'IBM Plex Mono',monospace;font-size:9px;font-weight:700;line-height:1.1;white-space:nowrap;`;
        labelSpan.textContent = `${String(st.category ?? "").slice(0, 10)}${st.wind_kt > 0 ? ` ${st.wind_kt}kt` : ""}`;

        el.appendChild(outerRing);
        el.appendChild(labelSpan);

        el.onclick = () => {
          setSelectedVessel(null);
          setSelectedAircraft(null);
          setSelectedGdelt(null);
          setSelectedChokepoint(null);
          setSelectedStorm(st);
          setInspectorTab("details");
          setSidebarOpen(true);
          map.flyTo({ center: [st.lon, st.lat], zoom: 5.2, duration: isReducedMotionEnabled() ? 0 : 900 });
        };
        markersRef.current.push(new maplibregl.Marker({ element: el }).setLngLat([st.lon, st.lat]).addTo(map));
      }
    }

    if (showVessels) {
      for (const v of filteredVessels) {
        const isSel = selectedVessel?.mmsi === v.mmsi;
        const color = vesselColor(v.cargo_category, v.cargo_type);
        const size = isSel ? 20 : 15;
        const heading = Math.round(v.course || 0);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.title = `${v.name} (${v.cargo_type}) · ${v.speed_knots} kn · HDG ${heading}°`;
        btn.style.width = `${size}px`;
        btn.style.height = `${size}px`;
        btn.style.background = "transparent";
        btn.style.border = "none";
        btn.style.padding = "0";
        btn.style.cursor = "pointer";
        btn.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}" style="transform:rotate(${heading}deg);display:block;"><path d="M12 2L17 11L15.5 21H8.5L7 11L12 2Z" fill="${color}" stroke="${isSel ? "#FFFFFF" : "#0B0E14"}" stroke-width="${isSel ? "2.2" : "1.5"}" stroke-linejoin="round"/></svg>`;
        btn.onclick = () => {
          setSelectedGdelt(null);
          setSelectedAircraft(null);
          setSelectedChokepoint(null);
          setSelectedStorm(null);
          setSelectedVessel(v);
          setInspectorTab("details");
          setSidebarOpen(true);
        };
        markersRef.current.push(new maplibregl.Marker({ element: btn }).setLngLat([v.lon, v.lat]).addTo(map));
      }
    }

    if (showAircraft) {
      for (const a of filteredAircraft) {
        const isSel = selectedAircraft?.icao24 === a.icao24;
        const color = aircraftColor(a.category);
        const size = isSel ? 22 : 16;
        const track = Math.round(a.course || 0);
        const el = document.createElement("button");
        el.type = "button";
        el.title = `[ADS-B] ${a.callsign} (${a.model || a.category}) · ${a.altitude_ft} ft · TRK ${track}°`;
        el.style.width = `${size}px`;
        el.style.height = `${size}px`;
        el.style.background = "transparent";
        el.style.border = "none";
        el.style.padding = "0";
        el.style.cursor = "pointer";
        el.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}" style="transform:rotate(${track}deg);display:block;"><path d="M12 2L14 9L21 12.5V14.5L14 13L13.5 19L16.5 21V22.5L12 21.2L7.5 22.5V21L10.5 19L10 13L3 14.5V12.5L10 9L12 2Z" fill="${color}" stroke="${isSel ? "#FFFFFF" : "#0B0E14"}" stroke-width="${isSel ? "1.6" : "1"}" stroke-linejoin="round"/></svg>`;
        el.onclick = () => {
          setSelectedGdelt(null);
          setSelectedVessel(null);
          setSelectedChokepoint(null);
          setSelectedStorm(null);
          setSelectedAircraft(a);
          setInspectorTab("details");
          setSidebarOpen(true);
        };
        markersRef.current.push(new maplibregl.Marker({ element: el }).setLngLat([a.lon, a.lat]).addTo(map));
      }
    }

    if (showGdelt && gdeltEvents.length) {
      for (const ev of gdeltEvents) {
        const pin = document.createElement("button");
        pin.type = "button";
        pin.title = `[GDELT] ${ev.title}`;
        pin.style.width = "12px";
        pin.style.height = "12px";
        pin.style.transform = "rotate(45deg)";
        pin.style.backgroundColor = ev.severity === "high" ? "#F43F5E" : "#F59E0B";
        pin.style.border = "1.5px solid #FFFFFF";
        pin.style.cursor = "pointer";
        pin.onclick = () => {
          setSelectedVessel(null);
          setSelectedAircraft(null);
          setSelectedChokepoint(null);
          setSelectedStorm(null);
          setSelectedGdelt(ev);
          setInspectorTab("details");
          setSidebarOpen(true);
        };
        markersRef.current.push(new maplibregl.Marker({ element: pin }).setLngLat([ev.lon, ev.lat]).addTo(map));
      }
    }
  }, [
    filteredVessels,
    filteredAircraft,
    chokepoints,
    weatherStorms,
    gdeltEvents,
    showVessels,
    showAircraft,
    showGdelt,
    showChokepoints,
    showWeather,
    activeChokepoint,
    selectedVessel?.mmsi,
    selectedAircraft?.icao24,
    selectedChokepoint?.id,
    selectedStorm?.id,
    isDark,
  ]);

  function flyToWorld() {
    setActiveChokepoint("all");
    mapRef.current?.flyTo({ center: [24, 24], zoom: 1.9, duration: isReducedMotionEnabled() ? 0 : 900 });
  }

  function flyToChokepoint(cp: Chokepoint) {
    setActiveChokepoint(cp.id);
    mapRef.current?.flyTo({ center: [cp.lon, cp.lat], zoom: cp.zoom, duration: isReducedMotionEnabled() ? 0 : 950 });
  }

  // Live market quotes for selected vessel or selected aircraft
  const linkedSymbols = useMemo(() => {
    if (selectedVessel) return selectedVessel.linked_commodities ?? ["USOIL", "BRENT"];
    if (selectedAircraft) return selectedAircraft.linked_markets ?? ["XAUUSD", "USOIL", "BRENT"];
    return [];
  }, [selectedVessel, selectedAircraft]);
  const liveQuotes = useMarketListStream(linkedSymbols);

  const zoneStats = useMemo(() => {
    const tankers = filteredVessels.filter((v) => v.cargo_category === "oil" || v.cargo_category === "gas").length;
    const anchored = filteredVessels.filter((v) => v.speed_knots < 0.5).length;
    const avgSpeed =
      filteredVessels.length > 0
        ? filteredVessels.reduce((s, v) => s + v.speed_knots, 0) / filteredVessels.length
        : 0;
    return { total: filteredVessels.length, tankers, anchored, avgSpeed };
  }, [filteredVessels]);

  return (
    <div
      data-content-padding="false"
      data-layout-kind="multipane"
      className="relative flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-[var(--bg-workspace)] font-sans text-[var(--text-primary)]"
    >
      {/* Top Bar: World Reset + Chokepoints + Layer Toggles (AIS / ADS-B / GDELT) */}
      <div className="z-20 flex shrink-0 flex-col gap-1.5 border-b border-[var(--border-default)] bg-[var(--bg-toolbar)] px-3 py-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* Back button (deep-link from Commodities) + Chokepoints + Весь мир (Все) */}
          <div className="flex items-center gap-1 overflow-x-auto [scrollbar-width:none]">
            {initialDeepLink.from ? (
              <button
                type="button"
                onClick={() =>
                  void navigate({
                    to: initialDeepLink.from === "commodities" ? "/commodities" : "/dashboard",
                    search: initialDeepLink.from === "commodities" ? ({ tab: "logistics" } as never) : undefined,
                  })
                }
                className="mr-1 inline-flex h-[var(--control-sm)] shrink-0 items-center gap-1 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)]"
              >
                <ArrowLeft className="size-3.5" />
                <span>Назад</span>
              </button>
            ) : null}
            <span className="mr-1 hidden items-center gap-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)] md:inline-flex">
              <Compass className="size-3.5 text-[var(--color-primary)]" />
              BMAP:
            </span>
            <button
              type="button"
              onClick={flyToWorld}
              className={`inline-flex shrink-0 items-center gap-1 rounded-[4px] border px-2 py-1 text-[11px] font-semibold transition-colors ${
                activeChokepoint === "all"
                  ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                  : "border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Globe className="size-3" />
              Весь мир (Все)
            </button>
            {chokepoints.map((cp) => (
              <button
                key={cp.id}
                type="button"
                onClick={() => flyToChokepoint(cp)}
                className={`shrink-0 rounded-[4px] border px-2 py-1 text-[11px] font-medium transition-colors ${
                  activeChokepoint === cp.id
                    ? "border-[var(--color-primary)] bg-[var(--color-primary)]/15 text-[var(--color-primary)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {cp.name}
              </button>
            ))}
          </div>

          {/* Layer Toggles */}
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 text-[10.5px]">
            <label className="flex cursor-pointer items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-[var(--text-secondary)]">
              <input type="checkbox" checked={showVessels} onChange={(e) => setShowVessels(e.target.checked)} />
              <span>{bmapLoading && vessels.length === 0 ? "AIS загружается…" : `Суда AIS (${filteredVessels.length})`}</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-[var(--text-secondary)]">
              <input type="checkbox" checked={showAircraft} onChange={(e) => setShowAircraft(e.target.checked)} />
              <Plane className="size-3 text-[var(--color-primary)]" />
              <span>Авиация (ADS-B · {bmapLoading && aircraft.length === 0 ? "…" : filteredAircraft.length})</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-[var(--text-secondary)]">
              <input type="checkbox" checked={showGdelt} onChange={(e) => setShowGdelt(e.target.checked)} />
              <span className="text-[var(--color-loss)]">GDELT ({gdeltEvents.length})</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-[var(--text-secondary)]">
              <input type="checkbox" checked={showWeather} onChange={(e) => setShowWeather(e.target.checked)} />
              <CloudLightning className="size-3 text-[var(--color-warning)]" />
              <span>Штормы ({weatherStorms.length})</span>
            </label>
            <label className="hidden cursor-pointer items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-[var(--text-secondary)] xl:flex">
              <input type="checkbox" checked={showChokepoints} onChange={(e) => setShowChokepoints(e.target.checked)} />
              <span>Проливы</span>
            </label>
            <button
              type="button"
              onClick={() => setSidebarOpen((v) => !v)}
              className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-toolbar)]"
            >
              {sidebarOpen ? <ChevronRight className="size-3.5" /> : <ChevronLeft className="size-3.5" />}
              Инспектор
            </button>
          </div>
        </div>

        {/* Row 2: Search (MMSI/IMO/Flag/Callsign) + Vessel Categories + Aviation Subfilters */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="relative w-56">
              <Search className="pointer-events-none absolute top-1.5 left-2 size-3.5 text-[var(--text-secondary)]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="MMSI, IMO, судно, флаг, позывной..."
                className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] pr-6 pl-7 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:border-[var(--color-primary)] focus:outline-none"
              />
              {searchQuery ? (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  aria-label="Очистить"
                  className="absolute top-1.5 right-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </div>

            <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[10.5px]">
              {VESSEL_CATEGORIES.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setVesselCategory(c.id)}
                  className={`rounded-[3px] px-2 py-0.5 font-medium transition-colors ${
                    vesselCategory === c.id
                      ? "bg-[var(--color-primary)] text-white"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {c.label}
                </button>
              ))}
            </div>
          </div>

          {showAircraft ? (
            <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[10.5px]">
              {AIRCRAFT_CATEGORIES.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setAircraftCategory(c.id)}
                  className={`rounded-[3px] px-2 py-0.5 font-medium transition-colors ${
                    aircraftCategory === c.id
                      ? "bg-[var(--color-primary)] text-white"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {c.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      {/* Main Map Canvas + Right Collapsible 340px Tabbed Inspector */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div className="relative h-full min-h-0 flex-1 overflow-hidden">
          <div ref={mapContainerRef} className="h-full w-full" />
          {bmapLoading && (
            <div className="pointer-events-none absolute inset-0 z-30">
              <MapSkeleton />
            </div>
          )}
        </div>

        {sidebarOpen && (
          <aside className="z-10 flex h-full min-h-0 w-[340px] shrink-0 flex-col overflow-hidden border-l border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            {/* Inspector Header + Tab Bar */}
            <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5">
              <div className="flex items-center gap-1">
                {(
                  [
                    { id: "alerts", label: `Алерты (${alerts.length})` },
                    { id: "vessels", label: bmapLoading && vessels.length === 0 ? "Суда (…)" : `Суда (${filteredVessels.length})` },
                    { id: "aircraft", label: bmapLoading && aircraft.length === 0 ? "Борта (…)" : `Борта (${filteredAircraft.length})` },
                    { id: "details", label: "Детали" },
                  ] as const
                ).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setInspectorTab(t.id)}
                    className={`rounded-[3px] px-1.5 py-1 text-[10px] font-semibold transition-colors ${
                      inspectorTab === t.id
                        ? "bg-[var(--color-primary)] text-white"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => setSidebarOpen(false)}
                title="Скрыть инспектор"
                className="rounded-[3px] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
              >
                <X className="size-3.5" />
              </button>
            </div>

            {/* Traffic Summary Strip */}
            <div className="grid shrink-0 grid-cols-3 gap-px border-b border-[var(--border-subtle)] bg-[var(--border-subtle)] text-center font-mono tabular-nums">
              <div className="bg-[var(--bg-surface)] p-2">
                <div className="font-sans text-[9px] uppercase text-[var(--text-secondary)]">Нефть / Газ</div>
                <div className="text-[14px] font-semibold text-[var(--color-warning)]">
                  {bmapLoading && vessels.length === 0 ? "—" : zoneStats.tankers}
                </div>
              </div>
              <div className="bg-[var(--bg-surface)] p-2">
                <div className="font-sans text-[9px] uppercase text-[var(--text-secondary)]">Ср. узлы</div>
                <div className="text-[14px] font-semibold text-[var(--text-primary)]">
                  {bmapLoading && vessels.length === 0 ? "—" : zoneStats.avgSpeed.toFixed(1)}
                </div>
              </div>
              <div className="bg-[var(--bg-surface)] p-2">
                <div className="font-sans text-[9px] uppercase text-[var(--text-secondary)]">На якоре</div>
                <div className="text-[14px] font-semibold text-[var(--text-secondary)]">
                  {bmapLoading && vessels.length === 0 ? "—" : zoneStats.anchored}
                </div>
              </div>
            </div>

            {/* Tab Content Area */}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {inspectorTab === "alerts" && (
                <div className="bg-[var(--bg-workspace)]">
                  <button
                    type="button"
                    onClick={() => setAlertsExpanded((v) => !v)}
                    className="flex w-full items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2 text-[10.5px] font-semibold uppercase tracking-[0.05em] text-[var(--color-warning)] hover:bg-[var(--bg-toolbar)]/60"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <Radio className="size-3.5" />
                      Морские и Гео-алерты ({alerts.length})
                    </span>
                    {alertsExpanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                  </button>
                  {alertsExpanded && (
                    <div className="divide-y divide-[var(--border-subtle)]">
                      {alerts.length === 0 ? (
                        <div className="px-3 py-4 text-center text-[11px] text-[var(--text-secondary)]">
                          Нет активных алертов
                        </div>
                      ) : (
                        alerts.map((al) => (
                          <div key={al.id} className="px-3 py-2 text-[10.5px]">
                            <div className="font-medium leading-snug text-[var(--text-primary)]">
                              {stripHtmlSafe(al.title)}
                            </div>
                            <div className="mt-1 flex items-center justify-between text-[9.5px] text-[var(--text-secondary)]">
                              <span>{al.source}</span>
                              <span className="font-mono tabular-nums">
                                {formatTerminalDateTime(al.published_at, { timezone: "UTC" })}
                              </span>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              )}

              {inspectorTab === "vessels" && (
                <div className="divide-y divide-[var(--border-subtle)]">
                  {bmapLoading && vessels.length === 0 ? (
                    <div className="px-3 py-6 text-center text-[11px] text-[var(--text-secondary)]">
                      AIS загружается…
                    </div>
                  ) : filteredVessels.length === 0 ? (
                    <div className="px-3 py-6 text-center text-[11px] text-[var(--text-secondary)]">
                      Суда по фильтру не найдены
                    </div>
                  ) : (
                    filteredVessels.map((v) => (
                      <button
                        key={v.mmsi}
                        type="button"
                        onClick={() => {
                          setSelectedAircraft(null);
                          setSelectedGdelt(null);
                          setSelectedVessel(v);
                          setInspectorTab("details");
                          mapRef.current?.flyTo({ center: [v.lon, v.lat], zoom: 8.2, duration: isReducedMotionEnabled() ? 0 : 700 });
                        }}
                        className={`flex w-full items-center justify-between px-3 py-2 text-left text-[11px] transition-colors hover:bg-[var(--bg-toolbar)]/60 ${
                          selectedVessel?.mmsi === v.mmsi ? "bg-[var(--color-primary)]/10" : ""
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span
                              className="h-2 w-2 shrink-0 rounded-full"
                              style={{ backgroundColor: v.sanctioned ? "#DC2626" : vesselColor(v.cargo_category, v.cargo_type) }}
                            />
                            <span className="truncate font-semibold text-[var(--text-primary)]">{v.name}</span>
                            {v.sanctioned && (
                              <span className="shrink-0 rounded bg-red-600/20 px-1 py-0.5 font-mono text-[8.5px] font-bold text-red-500">
                                SANCTIONED
                              </span>
                            )}
                          </div>
                          <div className="truncate text-[10px] text-[var(--text-secondary)]">
                            {v.cargo_type} · {v.origin ? `${v.origin} → ` : ""}
                            {v.destination}
                          </div>
                        </div>
                        <span className="shrink-0 font-mono text-[10px] font-medium tabular-nums text-[var(--text-secondary)]">
                          {v.speed_knots.toFixed(1)} kn
                        </span>
                      </button>
                    ))
                  )}
                </div>
              )}

              {inspectorTab === "aircraft" && (
                <div className="divide-y divide-[var(--border-subtle)]">
                  {!showAircraft && (
                    <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2 text-[10.5px] text-[var(--text-secondary)]">
                      Слой авиации ADS-B выключен на карте.{" "}
                      <button
                        type="button"
                        onClick={() => setShowAircraft(true)}
                        className="font-semibold text-[var(--color-primary)] hover:underline"
                      >
                        Включить слой →
                      </button>
                    </div>
                  )}
                  {filteredAircraft.length === 0 ? (
                    <div className="px-3 py-6 text-center text-[11px] text-[var(--text-secondary)]">
                      Борта по фильтру не найдены
                    </div>
                  ) : (
                    filteredAircraft.slice(0, 40).map((a) => (
                      <button
                        key={a.icao24}
                        type="button"
                        onClick={() => {
                          setSelectedVessel(null);
                          setSelectedGdelt(null);
                          setSelectedAircraft(a);
                          setShowAircraft(true);
                          setInspectorTab("details");
                          mapRef.current?.flyTo({ center: [a.lon, a.lat], zoom: 6.5, duration: isReducedMotionEnabled() ? 0 : 700 });
                        }}
                        className={`flex w-full items-center justify-between px-3 py-2 text-left text-[11px] transition-colors hover:bg-[var(--bg-toolbar)]/60 ${
                          selectedAircraft?.icao24 === a.icao24 ? "bg-[var(--color-primary)]/10" : ""
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span
                              className="h-2 w-2 shrink-0 rounded-full"
                              style={{ backgroundColor: aircraftColor(a.category) }}
                            />
                            <span className="truncate font-mono font-semibold text-[var(--text-primary)]">
                              {a.callsign}
                            </span>
                          </div>
                          <div className="truncate text-[10px] text-[var(--text-secondary)]">
                            {a.model || a.category} · {a.operator || a.country}
                          </div>
                        </div>
                        <span className="shrink-0 font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
                          {a.altitude_ft.toLocaleString("en-US")} ft
                        </span>
                      </button>
                    ))
                  )}
                </div>
              )}

              {inspectorTab === "details" && (
                <div>
                  {!selectedVessel && !selectedAircraft && !selectedGdelt && !selectedChokepoint && !selectedStorm && (
                    <div className="px-4 py-8 text-center text-[11px] text-[var(--text-secondary)]">
                      Выберите судно, самолёт, пролив, шторм или событие GDELT на карте или в списке для просмотра досье и маршрута.
                    </div>
                  )}

                  {selectedChokepoint && (
                    <div className="space-y-2.5 border-b border-[var(--border-subtle)] p-3 text-[11px]">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Compass className="size-3.5 shrink-0 text-[var(--color-primary)]" />
                          <span className="truncate font-semibold text-[var(--text-primary)]">{selectedChokepoint.name}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setSelectedChokepoint(null)}
                          aria-label="Закрыть инспектор"
                          title="Закрыть (Esc)"
                          className="ht-pressable inline-flex size-6 shrink-0 items-center justify-center rounded-[4px] border border-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
                        >
                          <X className="size-3.5" />
                        </button>
                      </div>
                      <div className="grid grid-cols-2 gap-2 font-mono tabular-nums">
                        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                          <div className="font-sans text-[10px] text-[var(--text-secondary)]">Транзит судов / день</div>
                          <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                            {selectedChokepoint.daily_transits ?? "—"}
                          </div>
                        </div>
                        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                          <div className="font-sans text-[10px] text-[var(--text-secondary)]">Отклонение от нормы</div>
                          <div
                            className="text-[12.5px] font-semibold"
                            style={{
                              color:
                                (selectedChokepoint.change_pct ?? 0) <= -15
                                  ? "var(--color-loss)"
                                  : (selectedChokepoint.change_pct ?? 0) <= -5
                                    ? "var(--color-warning)"
                                    : "var(--color-profit)",
                            }}
                          >
                            {selectedChokepoint.change_pct != null
                              ? `${selectedChokepoint.change_pct >= 0 ? "+" : ""}${selectedChokepoint.change_pct.toFixed(1)}%`
                              : "—"}
                          </div>
                        </div>
                      </div>
                      <div className="space-y-1 font-mono text-[10.5px] tabular-nums">
                        <div className="flex justify-between gap-2">
                          <span className="font-sans text-[var(--text-secondary)]">Статус IMF PortWatch</span>
                          <span className="font-sans font-semibold text-[var(--text-primary)]">
                            {selectedChokepoint.status || "Мониторинг"}
                          </span>
                        </div>
                        <div className="flex justify-between gap-2">
                          <span className="font-sans text-[var(--text-secondary)]">Координаты</span>
                          <span className="text-[var(--text-secondary)]">
                            {selectedChokepoint.lat.toFixed(2)}, {selectedChokepoint.lon.toFixed(2)}
                          </span>
                        </div>
                      </div>
                    </div>
                  )}

                  {selectedStorm && (
                    <div className="space-y-2.5 border-b border-[var(--color-warning)]/40 bg-[var(--color-warning)]/5 p-3 text-[11px]">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <CloudLightning className="size-3.5 shrink-0 text-[var(--color-warning)]" />
                          <span className="truncate font-semibold text-[var(--text-primary)]">{selectedStorm.name}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setSelectedStorm(null)}
                          aria-label="Закрыть инспектор"
                          title="Закрыть (Esc)"
                          className="ht-pressable inline-flex size-6 shrink-0 items-center justify-center rounded-[4px] border border-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
                        >
                          <X className="size-3.5" />
                        </button>
                      </div>
                      <div className="grid grid-cols-2 gap-2 font-mono tabular-nums">
                        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                          <div className="font-sans text-[10px] text-[var(--text-secondary)]">Категория / Источник</div>
                          <div className="font-sans text-[11.5px] font-semibold text-[var(--color-warning)]">
                            {selectedStorm.category}
                          </div>
                        </div>
                        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                          <div className="font-sans text-[10px] text-[var(--text-secondary)]">Ветер / Волна</div>
                          <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                            {selectedStorm.wind_kt > 0 ? `${selectedStorm.wind_kt} kt` : "—"}
                            {selectedStorm.wave_m ? ` · ${selectedStorm.wave_m.toFixed(1)} м` : ""}
                          </div>
                        </div>
                      </div>
                      <div className="space-y-1 text-[10.5px]">
                        <div className="flex justify-between gap-2">
                          <span className="text-[var(--text-secondary)]">Бассейн</span>
                          <span className="font-medium text-[var(--text-primary)]">{selectedStorm.basin}</span>
                        </div>
                        <div className="flex justify-between gap-2">
                          <span className="text-[var(--text-secondary)]">Уровень угрозы</span>
                          <span
                            className="font-mono font-semibold uppercase"
                            style={{
                              color:
                                selectedStorm.severity === "high"
                                  ? "var(--color-loss)"
                                  : selectedStorm.severity === "medium"
                                    ? "var(--color-warning)"
                                    : "var(--color-profit)",
                            }}
                          >
                            {selectedStorm.severity === "high"
                              ? "Высокий"
                              : selectedStorm.severity === "medium"
                                ? "Средний"
                                : "Низкий"}
                          </span>
                        </div>
                        {selectedStorm.energy_impact ? (
                          <p className="mt-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2 leading-relaxed text-[var(--text-secondary)]">
                            {selectedStorm.energy_impact}
                          </p>
                        ) : null}
                      </div>
                    </div>
                  )}

                  {selectedGdelt && (
                    <div className="border-b border-[var(--color-loss)]/40 bg-[var(--color-loss)]/10 p-3 text-[11px]">
                      <div className="mb-1 flex items-center justify-between">
                        <span className="inline-flex items-center gap-1 font-semibold uppercase text-[var(--color-loss)]">
                          <ShieldAlert className="size-3.5" />
                          GDELT · {selectedGdelt.category}
                        </span>
                        <button
                          type="button"
                          onClick={() => setSelectedGdelt(null)}
                          aria-label="Закрыть инспектор"
                          title="Закрыть (Esc)"
                          className="ht-pressable inline-flex size-6 shrink-0 items-center justify-center rounded-[4px] border border-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
                        >
                          <X className="size-3.5" />
                        </button>
                      </div>
                      <p className="font-medium leading-snug text-[var(--text-primary)]">{selectedGdelt.title}</p>
                      <div className="mt-1.5 flex items-center justify-between font-mono text-[10px] text-[var(--text-secondary)]">
                        <span>
                          {selectedGdelt.lat.toFixed(2)}, {selectedGdelt.lon.toFixed(2)}
                        </span>
                        <a
                          href={selectedGdelt.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-0.5 font-sans font-semibold text-[var(--color-primary)] hover:underline"
                        >
                          Источник
                          <ExternalLink className="size-2.5" />
                        </a>
                      </div>
                    </div>
                  )}

                  {selectedVessel && (
                    <div className="space-y-2.5 p-3 text-[11px]">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Ship
                            className="size-3.5 shrink-0"
                            style={{ color: vesselColor(selectedVessel.cargo_category, selectedVessel.cargo_type) }}
                          />
                          <span className="truncate font-semibold text-[var(--text-primary)]">{selectedVessel.name}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setSelectedVessel(null)}
                          aria-label="Закрыть инспектор"
                          title="Закрыть (Esc)"
                          className="ht-pressable inline-flex size-6 shrink-0 items-center justify-center rounded-[4px] border border-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
                        >
                          <X className="size-3.5" />
                        </button>
                      </div>

                      <div className="grid grid-cols-2 gap-y-1 font-mono text-[10px] tabular-nums">
                        <span className="font-sans text-[var(--text-secondary)]">Маршрут</span>
                        <span className="text-right font-semibold text-[var(--color-primary)]">
                          {selectedVessel.origin || "AIS"} → {selectedVessel.destination}
                        </span>
                        <span className="font-sans text-[var(--text-secondary)]">MMSI / IMO / Флаг</span>
                        <span className="text-right text-[var(--text-primary)]">
                          {selectedVessel.mmsi}
                          {selectedVessel.imo ? ` / ${selectedVessel.imo}` : ""} · {selectedVessel.flag}
                        </span>
                        <span className="font-sans text-[var(--text-secondary)]">Груз / Тоннаж</span>
                        <span className="text-right text-[var(--text-primary)]">
                          {selectedVessel.cargo_type}
                          {selectedVessel.tonnage_dwt ? ` · ${(selectedVessel.tonnage_dwt / 1000).toFixed(0)}k DWT` : ""}
                        </span>
                        <span className="font-sans text-[var(--text-secondary)]">Осадка / ETA</span>
                        <span className="text-right text-[var(--text-primary)]">
                          {selectedVessel.draught_m ? `${selectedVessel.draught_m} м` : "—"} · {selectedVessel.eta || "—"}
                        </span>
                        <span className="font-sans text-[var(--text-secondary)]">Скорость / Курс</span>
                        <span className="text-right text-[var(--text-primary)]">
                          {selectedVessel.speed_knots.toFixed(1)} kn · {Math.round(selectedVessel.course)}°
                        </span>
                      </div>

                      {linkedSymbols.length > 0 && (
                        <div className="space-y-1 border-t border-[var(--border-subtle)] pt-2">
                          <div className="text-[9.5px] font-semibold uppercase text-[var(--text-secondary)]">
                            Связанные рынки (клик → график)
                          </div>
                          <div className="grid grid-cols-2 gap-1">
                            {linkedSymbols.map((sym) => {
                              const q = liveQuotes[sym];
                              return (
                                <button
                                  key={sym}
                                  type="button"
                                  onClick={() => void navigate({ to: "/markets/$symbol", params: { symbol: sym } })}
                                  className="flex items-center justify-between rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 font-mono text-[10.5px] tabular-nums hover:border-[var(--color-primary)]"
                                >
                                  <span className="font-semibold text-[var(--color-primary)]">{sym}</span>
                                  <span className="text-[var(--text-primary)]">{q ? `$${q.price.toFixed(2)}` : "—"}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {selectedAircraft && (
                    <div className="space-y-2.5 p-3 text-[11px]">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Plane className="size-3.5 shrink-0" style={{ color: aircraftColor(selectedAircraft.category) }} />
                          <span className="truncate font-mono font-semibold text-[var(--text-primary)]">
                            {selectedAircraft.callsign} ({selectedAircraft.icao24.toUpperCase()})
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setSelectedAircraft(null)}
                          aria-label="Закрыть инспектор"
                          title="Закрыть (Esc)"
                          className="ht-pressable inline-flex size-6 shrink-0 items-center justify-center rounded-[4px] border border-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
                        >
                          <X className="size-3.5" />
                        </button>
                      </div>

                      {adsbdbLoading ? (
                        <TerminalSkeleton className="h-16 w-full" />
                      ) : (
                        <>
                          {adsbdbDetail?.url_photo_thumbnail ? (
                            <img
                              src={adsbdbDetail.url_photo_thumbnail}
                              alt={adsbdbDetail.model}
                              className="h-24 w-full rounded-[3px] border border-[var(--border-subtle)] object-cover"
                            />
                          ) : null}
                          <div className="grid grid-cols-2 gap-y-1 font-mono text-[10px] tabular-nums">
                            <span className="font-sans text-[var(--text-secondary)]">Маршрут</span>
                            <span
                              className="text-right font-sans font-semibold"
                              style={{ color: adsbdbDetail?.route_hidden ? "var(--color-warning)" : "var(--color-primary)" }}
                            >
                              {adsbdbDetail?.route_label || "Маршрут скрыт (Военный/Частный)"}
                            </span>
                            <span className="font-sans text-[var(--text-secondary)]">Регистрация</span>
                            <span className="text-right text-[var(--text-primary)]">
                              {adsbdbDetail?.registration || selectedAircraft.registration || "—"}
                            </span>
                            <span className="font-sans text-[var(--text-secondary)]">Модель ВС</span>
                            <span className="truncate text-right font-sans text-[var(--text-primary)]">
                              {adsbdbDetail?.model || selectedAircraft.model || "—"}
                            </span>
                            <span className="font-sans text-[var(--text-secondary)]">Оператор / Страна</span>
                            <span className="truncate text-right font-sans text-[var(--text-primary)]">
                              {adsbdbDetail?.operator || selectedAircraft.operator || "—"} (
                              {adsbdbDetail?.country || selectedAircraft.country || "—"})
                            </span>
                            <span className="font-sans text-[var(--text-secondary)]">Высота / Скорость / Курс</span>
                            <span className="text-right text-[var(--text-primary)]">
                              {selectedAircraft.altitude_ft.toLocaleString("en-US")} ft · {selectedAircraft.speed_knots} kn ·{" "}
                              {Math.round(selectedAircraft.course)}°
                            </span>
                          </div>
                        </>
                      )}

                      {linkedSymbols.length > 0 && (
                        <div className="space-y-1 border-t border-[var(--border-subtle)] pt-2">
                          <div className="text-[9.5px] font-semibold uppercase text-[var(--text-secondary)]">
                            Геополитика и рынки (клик → график)
                          </div>
                          <div className="grid grid-cols-2 gap-1">
                            {linkedSymbols.map((sym) => {
                              const q = liveQuotes[sym];
                              return (
                                <button
                                  key={sym}
                                  type="button"
                                  onClick={() => void navigate({ to: "/markets/$symbol", params: { symbol: sym } })}
                                  className="flex items-center justify-between rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 font-mono text-[10.5px] tabular-nums hover:border-[var(--color-primary)]"
                                >
                                  <span className="font-semibold text-[var(--color-primary)]">{sym}</span>
                                  <span className="text-[var(--text-primary)]">{q ? `$${q.price.toFixed(2)}` : "—"}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </aside>
        )}
        <BmapChunk8Overlay
          mapRef={mapRef}
          sanctionedVesselsCount={vessels.filter((v) => v.sanctioned).length}
        />
      </div>
    </div>
  );
}
