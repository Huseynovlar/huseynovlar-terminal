/**
 * Client-side 60 FPS Orbital Propagator using `satellite.js` v6 + CelesTrak OMM JSON.
 * Zero backend load: computes live lat/lon/alt/velocity and 95-minute Ground Track in browser.
 */

import {
  degreesLat,
  degreesLong,
  eciToGeodetic,
  gstime,
  json2satrec,
  type OMMJsonObject,
  propagate,
  type SatRec,
} from "satellite.js";

export interface PropagatedSatellite {
  noradId: number;
  name: string;
  lat: number;
  lon: number;
  altitudeKm: number;
  velocityKmS: number;
  satrec: SatRec;
}

export function compileSatelliteRecords(ommList: OMMJsonObject[]): Array<{ noradId: number; name: string; satrec: SatRec }> {
  const out: Array<{ noradId: number; name: string; satrec: SatRec }> = [];
  for (const item of ommList) {
    try {
      const satrec = json2satrec(item);
      if (satrec && satrec.error === 0) {
        out.push({
          noradId: Number(item.NORAD_CAT_ID) || 0,
          name: String(item.OBJECT_NAME || "SAT"),
          satrec,
        });
      }
    } catch {
      // Skip malformed OMM element gracefully
    }
  }
  return out;
}

export function propagateSatellitesAt(
  records: Array<{ noradId: number; name: string; satrec: SatRec }>,
  date: Date,
): PropagatedSatellite[] {
  const gmst = gstime(date);
  const results: PropagatedSatellite[] = [];

  for (const rec of records) {
    try {
      const pv = propagate(rec.satrec, date);
      if (!pv || !pv.position || typeof pv.position === "boolean") continue;
      const geo = eciToGeodetic(pv.position, gmst);
      const lat = degreesLat(geo.latitude);
      const lon = degreesLong(geo.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      let velKmS = 7.6;
      if (pv.velocity && typeof pv.velocity !== "boolean") {
        const vx = pv.velocity.x;
        const vy = pv.velocity.y;
        const vz = pv.velocity.z;
        velKmS = Math.sqrt(vx * vx + vy * vy + vz * vz);
      }
      results.push({
        noradId: rec.noradId,
        name: rec.name,
        lat: Number(lat.toFixed(4)),
        lon: Number(lon.toFixed(4)),
        altitudeKm: Number((geo.height || 0).toFixed(1)),
        velocityKmS: Number(velKmS.toFixed(2)),
        satrec: rec.satrec,
      });
    } catch {
      // ignore propagation error on decayed object
    }
  }
  return results;
}

/**
 * Compute orbital Ground Track segments split at the antimeridian (±180° longitude)
 * so MapLibre GL LineStrings never draw horizontal wraparound artifacts.
 */
export function computeGroundTrackSegments(
  satrec: SatRec,
  startDate: Date,
  durationMin = 95,
  stepMin = 2,
): Array<Array<[number, number]>> {
  const segments: Array<Array<[number, number]>> = [];
  let current: Array<[number, number]> = [];
  let prevLon: number | null = null;

  for (let m = -15; m <= durationMin; m += stepMin) {
    const t = new Date(startDate.getTime() + m * 60_000);
    try {
      const pv = propagate(satrec, t);
      if (!pv || !pv.position || typeof pv.position === "boolean") continue;
      const geo = eciToGeodetic(pv.position, gstime(t));
      const lat = degreesLat(geo.latitude);
      const lon = degreesLong(geo.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (prevLon !== null && Math.abs(lon - prevLon) > 180) {
        if (current.length >= 2) segments.push(current);
        current = [];
      }
      current.push([Number(lon.toFixed(3)), Number(lat.toFixed(3))]);
      prevLon = lon;
    } catch {
      // skip step
    }
  }
  if (current.length >= 2) segments.push(current);
  return segments;
}
