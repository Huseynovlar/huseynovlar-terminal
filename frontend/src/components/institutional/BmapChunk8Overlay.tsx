import { type RefObject, useCallback, useEffect, useRef, useState } from "react";

import { useNavigate } from "@tanstack/react-router";
import type * as GeoJSON from "geojson";
import { CloudLightning, Flame, Globe, Orbit, Radio, ShieldAlert, Ship, Waves } from "lucide-react";
import * as maplibregl from "maplibre-gl";
import type { OMMJsonObject } from "satellite.js";

import { SplitViewInspector } from "@/components/core";
import { BmapCountryDrawer, type CountryDossierData } from "@/components/institutional/BmapCountryDrawer";
import { apiRequest } from "@/framework/api-client";
import {
  compileSatelliteRecords,
  computeGroundTrackSegments,
  type PropagatedSatellite,
  propagateSatellitesAt,
} from "@/lib/satellite-propagator";

interface BmapGeoLayers {
  firms: {
    configured: boolean;
    note: string | null;
    points: Array<{ id: string; lat: number; lon: number; frp: number; satellite: string; acq_time: string; near_infra: string; note: string }>;
  };
  earthquakes: {
    source: string;
    items: Array<{ id: string; title: string; mag: number; lat: number; lon: number; depth_km: number; risk_tag: string }>;
  };
  cloudflare_radar: {
    anomalies: Array<{ country: string; iso2: string; severity: string; drop_pct: number; reason: string }>;
  };
}

interface BmapWeatherPayload {
  hubs: Array<{ id: string; name: string; lat: number; lon: number; wind_kmh: number; pressure_hpa: number; temp_c: number; anomaly: string; severity: string; tickers: string[] }>;
  noaa_nhc_storms: Array<{ id: string; name: string; classification: string; lat: number; lon: number; intensity_kt: number; pressure_mb: number; tickers: string[] }>;
}

interface PortWatchChokepoint {
  id: string;
  name: string;
  lat: number;
  lon: number;
  daily_vessels: number;
  tankers_daily?: number;
  containers_daily?: number;
  transit_index_pct: number;
  yoy_pct: number;
  oil_mbd: number;
  status: string;
  tickers: string[];
}

interface PortWatchPayload {
  total_ports_tracked?: number;
  updated_at_utc?: string;
  chokepoints: PortWatchChokepoint[];
  recent_disruptions: Array<{ id: string; chokepoint: string; severity: string; impact: string; tickers: string[] }>;
}

interface CountriesPayload {
  metrics: Array<{ id: string; label: string }>;
  countries: CountryDossierData[];
}

const SAT_GROUPS = [
  { id: "stations", label: "Станции (МКС)" },
  { id: "gnss", label: "GPS / GLONASS" },
  { id: "starlink", label: "Starlink / Связь" },
  { id: "weather", label: "Метео / ДЗЗ" },
  { id: "military", label: "Военные" },
] as const;

export function BmapChunk8Overlay({
  mapRef,
  sanctionedVesselsCount = 0,
}: {
  mapRef: RefObject<maplibregl.Map | null>;
  sanctionedVesselsCount?: number;
}) {
  const navigate = useNavigate();

  // All heavy layers OFF by default for zero-lag map startup
  const [showFirms, setShowFirms] = useState(false);
  const [showQuakes, setShowQuakes] = useState(false);
  const [showWeather, setShowWeather] = useState(false);
  const [showPortWatch, setShowPortWatch] = useState(false);
  const [showCloudflare, setShowCloudflare] = useState(false);
  const [showSatellites, setShowSatellites] = useState(false);
  const [satGroup, setSatGroup] = useState<string>("stations");
  const [choroplethMetric, setChoroplethMetric] = useState<string>("off");

  const [geoLayers, setGeoLayers] = useState<BmapGeoLayers | null>(null);
  const [weather, setWeather] = useState<BmapWeatherPayload | null>(null);
  const [portwatch, setPortwatch] = useState<PortWatchPayload | null>(null);
  const [countriesData, setCountriesData] = useState<CountriesPayload | null>(null);
  const [selectedCountry, setSelectedCountry] = useState<CountryDossierData | null>(null);
  const [selectedPortWatch, setSelectedPortWatch] = useState<PortWatchChokepoint | null>(null);
  const [selectedSat, setSelectedSat] = useState<PropagatedSatellite | null>(null);
  const [panelOpen, setPanelOpen] = useState(true);

  const extraMarkersRef = useRef<maplibregl.Marker[]>([]);
  const satMarkersRef = useRef<maplibregl.Marker[]>([]);
  const satRecordsRef = useRef<ReturnType<typeof compileSatelliteRecords>>([]);
  const markerClickGuardRef = useRef<number>(0);

  // Lazy-fetch layer datasets only when toggled ON
  useEffect(() => {
    if ((showFirms || showQuakes || showCloudflare) && !geoLayers) {
      void apiRequest<BmapGeoLayers>("/institutional/bmap/layers").then(setGeoLayers).catch(() => {});
    }
  }, [geoLayers, showCloudflare, showFirms, showQuakes]);

  useEffect(() => {
    if (showWeather && !weather) {
      void apiRequest<BmapWeatherPayload>("/institutional/bmap/weather").then(setWeather).catch(() => {});
    }
  }, [showWeather, weather]);

  useEffect(() => {
    if (showPortWatch && !portwatch) {
      void apiRequest<PortWatchPayload>("/institutional/bmap/portwatch").then(setPortwatch).catch(() => {});
    }
  }, [portwatch, showPortWatch]);

  useEffect(() => {
    if (choroplethMetric !== "off" && !countriesData) {
      void apiRequest<CountriesPayload>(`/institutional/bmap/countries?metric=${encodeURIComponent(choroplethMetric)}`)
        .then(setCountriesData)
        .catch(() => {});
    }
  }, [choroplethMetric, countriesData]);

  // Draw Ground Track polyline on MapLibre when a satellite is clicked
  const drawGroundTrack = useCallback(
    (sat: PropagatedSatellite | null) => {
      const map = mapRef.current;
      if (!map || !map.isStyleLoaded()) return;
      const srcId = "bmap-sat-groundtrack";
      const layerId = "bmap-sat-groundtrack-line";
      if (!sat) {
        if (map.getLayer(layerId)) map.removeLayer(layerId);
        if (map.getSource(srcId)) map.removeSource(srcId);
        return;
      }
      const segments = computeGroundTrackSegments(sat.satrec, new Date(), 95, 2);
      const geojson = {
        type: "FeatureCollection" as const,
        features: segments.map((coords) => ({
          type: "Feature" as const,
          properties: {},
          geometry: { type: "LineString" as const, coordinates: coords },
        })),
      };
      const existing = map.getSource(srcId) as maplibregl.GeoJSONSource | undefined;
      if (existing) {
        existing.setData(geojson);
      } else {
        map.addSource(srcId, { type: "geojson", data: geojson });
        map.addLayer({
          id: layerId,
          type: "line",
          source: srcId,
          paint: { "line-color": "#38BDF8", "line-width": 1.6, "line-dasharray": [3, 2] },
        });
      }
    },
    [mapRef],
  );

  // 60 FPS client-side satellite.js propagation loop (updates markers at smooth cadence without backend requests)
  useEffect(() => {
    for (const m of satMarkersRef.current) m.remove();
    satMarkersRef.current = [];
    satRecordsRef.current = [];
    setSelectedSat(null);
    drawGroundTrack(null);

    if (!showSatellites) return;
    let alive = true;
    let intervalId: number | null = null;
    let rafId = 0;
    let cleanupVis: (() => void) | null = null;

    void apiRequest<{ satellites: OMMJsonObject[] }>(`/institutional/bmap/satellites?group=${encodeURIComponent(satGroup)}&limit=35`)
      .then((res) => {
        if (!alive) return;
        const compiled = compileSatelliteRecords(res.satellites || []);
        satRecordsRef.current = compiled;

        const map = mapRef.current;
        if (!map) return;

        const paintFrame = () => {
          rafId = 0;
          if (!alive || document.hidden) return;
          const liveSats = propagateSatellitesAt(satRecordsRef.current, new Date());
          if (satMarkersRef.current.length !== liveSats.length) {
            for (const m of satMarkersRef.current) m.remove();
            satMarkersRef.current = liveSats.map((sat) => {
              const el = document.createElement("button");
              el.type = "button";
              el.title = `${sat.name} · ${sat.altitudeKm} км · ${sat.velocityKmS} км/с`;
              el.style.width = "10px";
              el.style.height = "10px";
              el.style.borderRadius = "9999px";
              el.style.backgroundColor = "#38BDF8";
              el.style.border = "1.5px solid #0F172A";
              el.style.cursor = "pointer";
              el.addEventListener("click", (ev) => {
                ev.stopPropagation();
                setSelectedSat(sat);
                drawGroundTrack(sat);
              });
              return new maplibregl.Marker({ element: el }).setLngLat([sat.lon, sat.lat]).addTo(map);
            });
          } else {
            for (let i = 0; i < liveSats.length; i++) {
              satMarkersRef.current[i]?.setLngLat([liveSats[i].lon, liveSats[i].lat]);
            }
          }
        };

        const schedulePaint = () => {
          if (!alive || document.hidden || rafId) return;
          rafId = window.requestAnimationFrame(paintFrame);
        };

        const startLoop = () => {
          if (intervalId !== null || document.hidden) return;
          schedulePaint();
          intervalId = window.setInterval(schedulePaint, 250);
        };

        const stopLoop = () => {
          if (intervalId !== null) {
            window.clearInterval(intervalId);
            intervalId = null;
          }
          if (rafId) {
            window.cancelAnimationFrame(rafId);
            rafId = 0;
          }
        };

        const onVisibilityChange = () => {
          if (!alive) return;
          if (document.hidden) {
            stopLoop();
          } else {
            startLoop();
          }
        };
        document.addEventListener("visibilitychange", onVisibilityChange);
        if (!document.hidden) {
          startLoop();
        }
        cleanupVis = () => {
          document.removeEventListener("visibilitychange", onVisibilityChange);
          stopLoop();
        };
      })
      .catch(() => {});

    return () => {
      alive = false;
      cleanupVis?.();
      if (intervalId !== null) window.clearInterval(intervalId);
      if (rafId) window.cancelAnimationFrame(rafId);
      for (const m of satMarkersRef.current) m.remove();
      satMarkersRef.current = [];
      drawGroundTrack(null);
    };
  }, [drawGroundTrack, mapRef, satGroup, showSatellites]);

  // Render FIRMS / Earthquakes / Weather / PortWatch / Country Choropleth markers
  useEffect(() => {
    for (const m of extraMarkersRef.current) m.remove();
    extraMarkersRef.current = [];
    const map = mapRef.current;
    if (!map) return;

    const addMarker = (lon: number, lat: number, color: string, size: number, title: string, onClick?: () => void) => {
      const el = document.createElement("button");
      el.type = "button";
      el.title = title;
      el.setAttribute("aria-label", title);
      el.style.width = `${size}px`;
      el.style.height = `${size}px`;
      el.style.borderRadius = "9999px";
      el.style.backgroundColor = color;
      el.style.border = "1.5px solid #0F172A";
      el.style.cursor = "pointer";
      el.style.zIndex = "15";
      const stopBubble = (ev: Event) => {
        ev.stopPropagation();
        markerClickGuardRef.current = Date.now();
      };
      el.addEventListener("pointerdown", stopBubble);
      el.addEventListener("mousedown", stopBubble);
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        markerClickGuardRef.current = Date.now();
        onClick?.();
      });
      const mk = new maplibregl.Marker({ element: el }).setLngLat([lon, lat]).addTo(map);
      extraMarkersRef.current.push(mk);
    };

    if (showFirms && geoLayers) {
      for (const p of geoLayers.firms.points) {
        addMarker(p.lon, p.lat, "#F97316", 11, `NASA FIRMS: ${p.near_infra} | FRP ${p.frp} MW (${p.satellite}, ${p.acq_time}) — ${p.note}`);
      }
    }

    if (showQuakes && geoLayers) {
      for (const q of geoLayers.earthquakes.items) {
        const sz = Math.min(20, Math.max(10, Math.round(q.mag * 2.4)));
        addMarker(q.lon, q.lat, "#EF4444", sz, `USGS ${q.title} · Глубина ${q.depth_km} км · Риск: ${q.risk_tag}`);
      }
    }

    if (showWeather && weather) {
      for (const h of weather.hubs) {
        const col = h.severity === "high" ? "#A855F7" : h.severity === "medium" ? "#38BDF8" : "#10B981";
        addMarker(
          h.lon,
          h.lat,
          col,
          13,
          `${h.name}: ${h.temp_c}°C, ветер ${h.wind_kmh} км/ч, ${h.pressure_hpa} гПа — ${h.anomaly} (${h.tickers.join(", ")})`,
          () => {
            if (h.tickers[0]) void navigate({ to: "/markets/$symbol", params: { symbol: h.tickers[0] } });
          },
        );
      }
      for (const st of weather.noaa_nhc_storms) {
        addMarker(st.lon, st.lat, "#DC2626", 16, `NOAA NHC ${st.name} (${st.classification}) · ${st.intensity_kt} kt · ${st.pressure_mb} mb`);
      }
    }

    if (showPortWatch && portwatch) {
      for (const cp of portwatch.chokepoints) {
        const col = cp.status === "disrupted" ? "#DC2626" : cp.status === "elevated" ? "#F59E0B" : "#10B981";
        addMarker(
          cp.lon,
          cp.lat,
          col,
          16,
          `IMF PortWatch ${cp.name}: Индекс транзита ${cp.transit_index_pct}% (YoY ${cp.yoy_pct}%), ${cp.daily_vessels} судов/д, нефть ${cp.oil_mbd}M б/д`,
          () => {
            setSelectedCountry(null);
            setSelectedPortWatch(cp);
          },
        );
      }
    }

    return () => {
      for (const m of extraMarkersRef.current) m.remove();
      extraMarkersRef.current = [];
    };
  }, [geoLayers, mapRef, navigate, portwatch, showFirms, showPortWatch, showQuakes, showWeather, weather]);

  // Polygonal GeoJSON Country Choropleth Heatmap (replaces primitive circles)
  const worldGeoCacheRef = useRef<GeoJSON.FeatureCollection | null>(null);
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const srcId = "bmap-country-choropleth-src";
    const fillLayerId = "bmap-country-choropleth-fill";
    const lineLayerId = "bmap-country-choropleth-line";

    const cleanupLayers = () => {
      if (!map.getStyle()) return;
      if (map.getLayer(lineLayerId)) map.removeLayer(lineLayerId);
      if (map.getLayer(fillLayerId)) map.removeLayer(fillLayerId);
      if (map.getSource(srcId)) map.removeSource(srcId);
    };

    if (choroplethMetric === "off" || !countriesData) {
      cleanupLayers();
      return;
    }

    let alive = true;
    const countryByIso3 = new Map<string, CountryDossierData>();
    const valByIso3 = new Map<string, number>();
    let maxVal = 1;

    for (const c of countriesData.countries) {
      const iso = c.iso3.toUpperCase();
      countryByIso3.set(iso, c);
      let rawVal = 0;
      if (choroplethMetric === "all") {
        rawVal = Math.log10(Math.max(10, c.gdp_b)) * 25 + Math.min(40, c.gold_reserves_t / 100) + Math.min(30, c.oil_reserves_bb / 5);
      } else if (choroplethMetric === "copper_mt") {
        rawVal = c.minerals.copper_mt;
      } else {
        rawVal = Number((c as unknown as Record<string, unknown>)[choroplethMetric] ?? 0);
      }
      valByIso3.set(iso, rawVal);
      if (rawVal > maxVal) maxVal = rawVal;
    }

    const applyPolygons = (worldGeo: GeoJSON.FeatureCollection) => {
      if (!alive || !map.isStyleLoaded()) return;
      const enriched: GeoJSON.FeatureCollection = {
        type: "FeatureCollection",
        features: worldGeo.features
          .filter((f) => {
            const iso = String(f.id ?? (f.properties as Record<string, unknown> | null)?.ISO_A3 ?? "").toUpperCase();
            return countryByIso3.has(iso);
          })
          .map((f) => {
            const iso = String(f.id ?? (f.properties as Record<string, unknown> | null)?.ISO_A3 ?? "").toUpperCase();
            const v = valByIso3.get(iso) ?? 0;
            const norm = Math.max(0.08, Math.min(1, v / maxVal));
            return {
              ...f,
              properties: {
                ...(f.properties ?? {}),
                iso3: iso,
                metricValue: v,
                metricNorm: norm,
              },
            };
          }),
      };

      const existing = map.getSource(srcId) as maplibregl.GeoJSONSource | undefined;
      if (existing) {
        existing.setData(enriched);
      } else {
        map.addSource(srcId, { type: "geojson", data: enriched });
        map.addLayer({
          id: fillLayerId,
          type: "fill",
          source: srcId,
          paint: {
            "fill-color": [
              "interpolate",
              ["linear"],
              ["get", "metricNorm"],
              0.08,
              "#1E3A8A",
              0.35,
              "#2563EB",
              0.65,
              "#0EA5E9",
              0.85,
              "#F59E0B",
              1.0,
              "#EF4444",
            ],
            "fill-opacity": 0.42,
          },
        });
        map.addLayer({
          id: lineLayerId,
          type: "line",
          source: srcId,
          paint: {
            "line-color": "#60A5FA",
            "line-width": 1,
            "line-opacity": 0.75,
          },
        });
      }
    };

    const onFillClick = (e: maplibregl.MapLayerMouseEvent) => {
      if (Date.now() - markerClickGuardRef.current < 300) return;
      const iso = String(e.features?.[0]?.properties?.iso3 ?? "").toUpperCase();
      const found = countryByIso3.get(iso);
      if (found) {
        setSelectedPortWatch(null);
        setSelectedCountry(found);
      }
    };
    const onEnter = () => {
      map.getCanvas().style.cursor = "pointer";
    };
    const onLeave = () => {
      map.getCanvas().style.cursor = "";
    };

    const run = async () => {
      if (!worldGeoCacheRef.current) {
        try {
          const resp = await fetch(
            "https://raw.githubusercontent.com/johan/world.geo.json/master/countries.geo.json",
          );
          if (resp.ok) {
            worldGeoCacheRef.current = (await resp.json()) as GeoJSON.FeatureCollection;
          }
        } catch {
          return;
        }
      }
      if (!alive || !worldGeoCacheRef.current) return;
      if (map.isStyleLoaded()) {
        applyPolygons(worldGeoCacheRef.current);
      } else {
        map.once("style.load", () => {
          if (worldGeoCacheRef.current) applyPolygons(worldGeoCacheRef.current);
        });
      }
      map.on("click", fillLayerId, onFillClick);
      map.on("mouseenter", fillLayerId, onEnter);
      map.on("mouseleave", fillLayerId, onLeave);
    };

    void run();

    return () => {
      alive = false;
      map.off("click", fillLayerId, onFillClick);
      map.off("mouseenter", fillLayerId, onEnter);
      map.off("mouseleave", fillLayerId, onLeave);
      cleanupLayers();
    };
  }, [choroplethMetric, countriesData, mapRef]);

  return (
    <>
      {/* Bottom-left Chunk 8 Layers & Choropleth Control Dock */}
      <div className="pointer-events-auto absolute bottom-12 left-3 z-20 w-[330px] max-w-[92vw] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs">
        <button
          type="button"
          onClick={() => setPanelOpen((o) => !o)}
          className="flex w-full items-center justify-between border-b border-[var(--border-subtle)] px-2.5 py-1.5 text-left font-semibold text-[var(--text-primary)]"
        >
          <span className="flex items-center gap-1.5">
            <Globe className="h-3.5 w-3.5 text-[var(--color-primary)]" />
            Слои BMAP (Спутники · FIRMS · USGS · Страны)
          </span>
          <span className="font-mono text-[10px] text-[var(--text-secondary)]">{panelOpen ? "−" : "+"}</span>
        </button>

        <div className="ht-accordion" data-open={panelOpen ? "true" : "false"}>
          <div className="ht-accordion-inner">
            <div className="pro-scroll max-h-[58vh] space-y-2.5 overflow-y-auto p-2.5 pb-4 text-[11px]">
              {/* Sanctioned vessels badge */}
              <div className="flex items-center justify-between rounded-[4px] border border-red-500/30 bg-red-500/10 px-2 py-1 text-[10px] text-red-500">
                <span className="flex items-center gap-1.5 font-semibold">
                  <span className="relative flex size-2 items-center justify-center">
                    {sanctionedVesselsCount > 0 ? (
                      <span className="ht-bmap-pulse-ring absolute inset-0 rounded-full bg-red-500/60" />
                    ) : null}
                    <span className="relative size-1.5 rounded-full bg-red-500" />
                  </span>
                  <ShieldAlert className="h-3 w-3" />
                  OpenSanctions / Теневой флот
                </span>
                <span className="font-mono font-bold tabular-nums">{sanctionedVesselsCount} судов</span>
              </div>

            {/* Layer checkboxes */}
            <div className="grid grid-cols-2 gap-1.5">
              <label className="flex cursor-pointer items-center gap-1.5">
                <input type="checkbox" checked={showSatellites} onChange={(e) => setShowSatellites(e.target.checked)} />
                <Orbit className="h-3 w-3 text-sky-400" />
                <span>Спутники (60 FPS)</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input type="checkbox" checked={showFirms} onChange={(e) => setShowFirms(e.target.checked)} />
                <Flame className="h-3 w-3 text-orange-500" />
                <span>NASA FIRMS</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input type="checkbox" checked={showQuakes} onChange={(e) => setShowQuakes(e.target.checked)} />
                <Waves className="h-3 w-3 text-red-500" />
                <span>USGS M≥4.5</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input type="checkbox" checked={showWeather} onChange={(e) => setShowWeather(e.target.checked)} />
                <CloudLightning className="h-3 w-3 text-purple-400" />
                <span>Погода / NOAA</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input type="checkbox" checked={showPortWatch} onChange={(e) => setShowPortWatch(e.target.checked)} />
                <Ship className="h-3 w-3 text-amber-500" />
                <span>IMF PortWatch</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input type="checkbox" checked={showCloudflare} onChange={(e) => setShowCloudflare(e.target.checked)} />
                <Radio className="h-3 w-3 text-emerald-500" />
                <span>Cloudflare Radar</span>
              </label>
            </div>

            {/* Satellite group switcher (supports All + multi-group) */}
            {showSatellites && (
              <div className="space-y-1 border-t border-[var(--border-subtle)] pt-1.5">
                <div className="text-[10px] text-[var(--text-secondary)]">Группа CelesTrak (Все или мульти-выбор):</div>
                <div className="flex flex-wrap gap-1">
                  <button
                    type="button"
                    onClick={() => setSatGroup("all")}
                    className={`rounded-[3px] border px-1.5 py-0.5 text-[10px] ${
                      satGroup === "all"
                        ? "border-[var(--color-primary)] bg-[var(--color-primary)]/20 font-semibold text-[var(--color-primary)]"
                        : "border-[var(--border-subtle)] text-[var(--text-secondary)]"
                    }`}
                  >
                    Все
                  </button>
                  {SAT_GROUPS.map((g) => {
                    const selectedSet = new Set(satGroup === "all" ? [] : satGroup.split(","));
                    const active = satGroup === "all" || selectedSet.has(g.id);
                    return (
                      <button
                        key={g.id}
                        type="button"
                        onClick={() => {
                          if (satGroup === "all") {
                            setSatGroup(g.id);
                          } else if (selectedSet.has(g.id)) {
                            selectedSet.delete(g.id);
                            setSatGroup(selectedSet.size > 0 ? Array.from(selectedSet).join(",") : "all");
                          } else {
                            selectedSet.add(g.id);
                            setSatGroup(Array.from(selectedSet).join(","));
                          }
                        }}
                        className={`rounded-[3px] border px-1.5 py-0.5 text-[10px] ${
                          active
                            ? "border-sky-400 bg-sky-500/20 font-semibold text-sky-400"
                            : "border-[var(--border-subtle)] text-[var(--text-secondary)]"
                        }`}
                      >
                        {g.label}
                      </button>
                    );
                  })}
                </div>
                {selectedSat && (
                  <div className="rounded-[4px] border border-sky-500/40 bg-sky-500/10 p-1.5 font-mono text-[10px] tabular-nums">
                    <div className="font-sans font-semibold text-[var(--text-primary)]">{selectedSat.name} (NORAD {selectedSat.noradId})</div>
                    <div>Высота: {selectedSat.altitudeKm} км · Скорость: {selectedSat.velocityKmS} км/с</div>
                  </div>
                )}
              </div>
            )}

            {/* Choropleth selector (unified DropSelect style) */}
            <div className="border-t border-[var(--border-subtle)] pt-1.5">
              <label className="mb-1 block text-[10px] text-[var(--text-secondary)]">
                Тепловая карта стран (клик по стране → Досье):
              </label>
              <select
                value={choroplethMetric}
                onChange={(e) => setChoroplethMetric(e.target.value)}
                className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
              >
                <option value="off">Выкл</option>
                <option value="all">Все (Индекс макро-силы)</option>
                <option value="oil_reserves_bb">Запасы нефти (млрд барр.)</option>
                <option value="oil_production_mbd">Добыча нефти (млн барр./д)</option>
                <option value="gold_reserves_t">Золотой запас ЦБ (тонны)</option>
                <option value="copper_mt">Запасы меди / металлов (Мт)</option>
                <option value="gdp_b">ВВП ($B)</option>
                <option value="public_debt_gdp_pct">Госдолг (% ВВП)</option>
                <option value="external_debt_b">Внешний долг ($B)</option>
                <option value="private_credit_gdp_pct">Кредит частн. сектору (% ВВП)</option>
                <option value="cpi_pct">Инфляция CPI (%)</option>
                <option value="population_m">Население (млн)</option>
              </select>
            </div>

            {/* Cloudflare Radar / PortWatch inline alerts */}
            {showCloudflare && geoLayers && (
              <div className="space-y-1 border-t border-border pt-1.5 text-[10px]">
                <div className="font-semibold text-foreground">Сбои интернета (Cloudflare Radar):</div>
                {geoLayers.cloudflare_radar.anomalies.map((a) => (
                  <div key={a.iso2} className="flex justify-between gap-2 text-muted-foreground">
                    <span>{a.country}: {a.reason}</span>
                    <span className="shrink-0 font-mono text-red-500">{a.drop_pct}%</span>
                  </div>
                ))}
              </div>
            )}

            {showPortWatch && portwatch && (
              <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-1.5 text-[10px]">
                <div className="font-semibold text-[var(--text-primary)]">
                  Проливы и порты (IMF PortWatch — клик → инспектор):
                </div>
                <div className="flex flex-wrap gap-1">
                  {portwatch.chokepoints.map((cp) => (
                    <button
                      key={cp.id}
                      type="button"
                      onClick={() => {
                        setSelectedCountry(null);
                        setSelectedPortWatch(cp);
                        const reduced =
                          typeof document !== "undefined" &&
                          (document.documentElement.classList.contains("reduced-motion") ||
                            document.documentElement.getAttribute("data-reduced-motion") === "true");
                        mapRef.current?.flyTo({ center: [cp.lon, cp.lat], zoom: 4.5, duration: reduced ? 0 : 700 });
                      }}
                      className={`rounded-[3px] border px-1.5 py-0.5 text-[10px] transition-colors ${
                        selectedPortWatch?.id === cp.id
                          ? "border-[var(--color-primary)] bg-[var(--color-primary)]/20 font-semibold text-[var(--color-primary)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] hover:border-[var(--color-primary)]"
                      }`}
                    >
                      {cp.name}
                    </button>
                  ))}
                </div>
                {portwatch.recent_disruptions.map((d) => (
                  <div key={d.id} className="text-[var(--text-secondary)]">
                    <strong className="text-[var(--text-primary)]">{d.chokepoint}:</strong> {d.impact}
                  </div>
                ))}
              </div>
            )}
            </div>
          </div>
        </div>
      </div>

      {/* Unified Right-Side SplitViewInspector: IMF PortWatch OR Country Dossier */}
      {selectedPortWatch ? (
        <SplitViewInspector
          open={Boolean(selectedPortWatch)}
          onClose={() => setSelectedPortWatch(null)}
          title={selectedPortWatch.name}
          badge={
            selectedPortWatch.status === "disrupted"
              ? "СБОЙ"
              : selectedPortWatch.status === "elevated"
                ? "ПОВЫШЕН"
                : "ШТАТНО"
          }
          subtitle="IMF PortWatch · Морской узел / пролив"
          icon={<Ship className="size-4" />}
          assetSymbol={selectedPortWatch.tickers[0]}
          className="z-20 rounded-none border-y-0 border-r-0 lg:w-[380px]"
          bodyClassName="space-y-3 text-xs"
        >
          {(() => {
            const tankersEst =
              selectedPortWatch.tankers_daily ??
              Math.max(1, Math.min(selectedPortWatch.daily_vessels, Math.round(selectedPortWatch.oil_mbd * 1.85)));
            const containersEst =
              selectedPortWatch.containers_daily ??
              Math.max(0, Math.round((selectedPortWatch.daily_vessels - tankersEst) * 0.62));
            const bulkOtherEst = Math.max(0, selectedPortWatch.daily_vessels - tankersEst - containersEst);
            const matchedDisruptions = (portwatch?.recent_disruptions ?? []).filter(
              (d) =>
                d.chokepoint.toLowerCase().includes(selectedPortWatch.name.split(" ")[0]?.toLowerCase() ?? "") ||
                d.chokepoint.toLowerCase().includes(selectedPortWatch.id.replace(/-/g, " ")),
            );

            return (
              <>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                  <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
                    1. Суточный трафик судов (IMF PortWatch)
                  </div>
                  <div className="grid grid-cols-2 gap-y-1.5 text-[11px]">
                    <span className="text-[var(--text-secondary)]">Всего судов / сутки</span>
                    <span className="text-right font-mono font-semibold tabular-nums">
                      {selectedPortWatch.daily_vessels} судов/д
                    </span>
                    <span className="text-[var(--text-secondary)]">Танкеры (оценка / сутки)</span>
                    <span className="text-right font-mono font-semibold tabular-nums text-[var(--color-primary)]">
                      {tankersEst} судов/д
                    </span>
                    <span className="text-[var(--text-secondary)]">Контейнеровозы (оценка / сутки)</span>
                    <span className="text-right font-mono tabular-nums">{containersEst} судов/д</span>
                    <span className="text-[var(--text-secondary)]">Балкеры и прочие суда</span>
                    <span className="text-right font-mono tabular-nums">{bulkOtherEst} судов/д</span>
                  </div>
                </div>

                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                  <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
                    2. Индекс транзита и нефтяной поток
                  </div>
                  <div className="grid grid-cols-2 gap-y-1.5 text-[11px]">
                    <span className="text-[var(--text-secondary)]">Индекс транзита</span>
                    <span className="text-right font-mono font-semibold tabular-nums">
                      {selectedPortWatch.transit_index_pct.toFixed(1)}%
                    </span>
                    <span className="text-[var(--text-secondary)]">Динамика YoY</span>
                    <span
                      className={`text-right font-mono font-semibold tabular-nums ${
                        selectedPortWatch.yoy_pct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                      }`}
                    >
                      {selectedPortWatch.yoy_pct >= 0 ? "+" : ""}
                      {selectedPortWatch.yoy_pct.toFixed(1)}%
                    </span>
                    <span className="text-[var(--text-secondary)]">Поток нефти и нефтепродуктов</span>
                    <span className="text-right font-mono font-semibold tabular-nums">
                      {selectedPortWatch.oil_mbd.toFixed(1)} млн барр./д
                    </span>
                    <span className="text-[var(--text-secondary)]">Координаты узла</span>
                    <span className="text-right font-mono tabular-nums">
                      {selectedPortWatch.lat.toFixed(2)}°, {selectedPortWatch.lon.toFixed(2)}°
                    </span>
                    {portwatch?.total_ports_tracked ? (
                      <>
                        <span className="text-[var(--text-secondary)]">Портов в контуре PortWatch</span>
                        <span className="text-right font-mono tabular-nums">
                          {portwatch.total_ports_tracked.toLocaleString("en-US")}
                        </span>
                      </>
                    ) : null}
                  </div>
                </div>

                {(matchedDisruptions.length > 0 || (portwatch?.recent_disruptions.length ?? 0) > 0) && (
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                    <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
                      3. Активные сбои морской торговли
                    </div>
                    <div className="space-y-1.5 text-[11px]">
                      {(matchedDisruptions.length > 0
                        ? matchedDisruptions
                        : (portwatch?.recent_disruptions ?? [])
                      ).map((d) => (
                        <div
                          key={d.id}
                          className="rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-[var(--text-primary)]">{d.chokepoint}</span>
                            <span
                              className={`rounded-[2px] px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase ${
                                d.severity === "high"
                                  ? "bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
                                  : d.severity === "medium"
                                    ? "bg-amber-500/15 text-amber-500"
                                    : "bg-[var(--bg-toolbar)] text-[var(--text-secondary)]"
                              }`}
                            >
                              {d.severity}
                            </span>
                          </div>
                          <p className="mt-1 text-[10.5px] text-[var(--text-secondary)]">{d.impact}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {selectedPortWatch.tickers.length > 0 && (
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                    <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
                      4. Связанные рынки (клик → график)
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {selectedPortWatch.tickers.map((sym) => (
                        <button
                          key={sym}
                          type="button"
                          onClick={() => void navigate({ to: "/markets/$symbol", params: { symbol: sym } })}
                          className="rounded-[3px] border border-[var(--color-primary)]/40 bg-[var(--color-primary)]/10 px-2 py-1 font-mono text-[10px] font-medium text-[var(--color-primary)] hover:bg-[var(--color-primary)] hover:text-white"
                        >
                          {sym}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            );
          })()}
        </SplitViewInspector>
      ) : (
        <BmapCountryDrawer
          country={selectedCountry}
          onClose={() => setSelectedCountry(null)}
          onOpenSymbol={(sym) => void navigate({ to: "/markets/$symbol", params: { symbol: sym } })}
        />
      )}
    </>
  );
}
