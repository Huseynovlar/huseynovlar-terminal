import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { OMMJsonObject } from "satellite.js";

import {
  compileSatelliteRecords,
  computeGroundTrackSegments,
  propagateSatellitesAt,
} from "../lib/satellite-propagator.ts";

const ISS_OMM: OMMJsonObject = {
  OBJECT_NAME: "ISS (ZARYA)",
  OBJECT_ID: "1998-067A",
  EPOCH: "2025-02-20T12:00:00.000000",
  MEAN_MOTION: 15.49560532,
  ECCENTRICITY: 0.0006703,
  INCLINATION: 51.6416,
  RA_OF_ASC_NODE: 247.4627,
  ARG_OF_PERICENTER: 130.536,
  MEAN_ANOMALY: 325.0288,
  EPHEMERIS_TYPE: 0,
  CLASSIFICATION_TYPE: "U",
  NORAD_CAT_ID: 25544,
  ELEMENT_SET_NO: 999,
  REV_AT_EPOCH: 49612,
  BSTAR: 0.0001027,
  MEAN_MOTION_DOT: 0.00016717,
  MEAN_MOTION_DDOT: 0.0,
};

describe("Chunk 8 Client-Side Satellite Propagator (satellite.js v6)", () => {
  it("compiles CelesTrak OMM JSON and propagates valid geodetic lat/lon/alt/velocity", () => {
    const records = compileSatelliteRecords([ISS_OMM]);
    assert.equal(records.length, 1);
    assert.equal(records[0].noradId, 25544);

    const sats = propagateSatellitesAt(records, new Date("2025-02-20T12:30:00Z"));
    assert.equal(sats.length, 1);
    const iss = sats[0];
    assert.ok(iss.lat >= -52 && iss.lat <= 52, `ISS lat out of inclination bounds: ${iss.lat}`);
    assert.ok(iss.lon >= -180 && iss.lon <= 180, `ISS lon out of bounds: ${iss.lon}`);
    assert.ok(iss.altitudeKm > 350 && iss.altitudeKm < 480, `ISS altitude unexpected: ${iss.altitudeKm}`);
    assert.ok(iss.velocityKmS > 7.0 && iss.velocityKmS < 8.2, `ISS velocity unexpected: ${iss.velocityKmS}`);
  });

  it("computes antimeridian-safe Ground Track segments for MapLibre GL", () => {
    const [rec] = compileSatelliteRecords([ISS_OMM]);
    const segments = computeGroundTrackSegments(rec.satrec, new Date("2025-02-20T12:30:00Z"), 95, 2);
    assert.ok(segments.length >= 1);
    for (const seg of segments) {
      assert.ok(seg.length >= 2);
      for (let i = 1; i < seg.length; i++) {
        const dLon = Math.abs(seg[i][0] - seg[i - 1][0]);
        assert.ok(dLon <= 180, `Antimeridian wraparound not split: dLon=${dLon}`);
      }
    }
  });
});
