import { expect, test } from "bun:test";
import { openDb } from "../db.ts";
import { insertEvent } from "../events/store.ts";
import type { CameraId } from "../types.ts";
import { insertSample, maskKeyOf, recentSamples, SAMPLE_KEEP_MS, SAMPLE_MAX_PER_CAMERA } from "./sample-store.ts";

const cam = "cam1" as CameraId;
const NOW = 100 * 24 * 3600_000;
const sample = (atMs: number, extra: Partial<Parameters<typeof insertSample>[1]> = {}) => ({ cameraId: cam, eventId: null, atMs, object: false, sustained: [0.2, 0.1], maskKey: "k", ...extra });

test("a sample comes back with its curve and flag, newest first", () => {
  const db = openDb(":memory:");
  insertSample(db, sample(NOW - 2000, { object: true, sustained: [0.3, 0.2, 0.1] }), NOW);
  insertSample(db, sample(NOW - 1000), NOW);
  expect(recentSamples(db, cam, "k", NOW)).toEqual([
    { at: NOW - 1000, object: false, sustained: [0.2, 0.1], thumbEventId: null },
    { at: NOW - 2000, object: true, sustained: [0.3, 0.2, 0.1], thumbEventId: null },
  ]);
});

test("only samples recorded under the current masks are returned", () => {
  const db = openDb(":memory:");
  insertSample(db, sample(NOW - 1000, { maskKey: maskKeyOf([]) }), NOW);
  insertSample(db, sample(NOW - 2000, { maskKey: maskKeyOf([{ points: [[0, 0], [1, 0], [1, 1]] }]) }), NOW);
  expect(recentSamples(db, cam, maskKeyOf([]), NOW).map((s) => s.at)).toEqual([NOW - 1000]);
  expect(maskKeyOf([])).toBe(maskKeyOf([]));
});

test("the event id is given only while the event exists and has a thumbnail", () => {
  const db = openDb(":memory:");
  const withThumb = insertEvent(db, { cameraId: cam, source: "pixel", startMs: 1, score: 0.1, labels: [] });
  const without = insertEvent(db, { cameraId: cam, source: "pixel", startMs: 2, score: 0.1, labels: [] });
  db.query(`UPDATE events SET has_thumb = 1 WHERE id = ?`).run(withThumb.id);
  const gone = insertEvent(db, { cameraId: cam, source: "pixel", startMs: 3, score: 0.1, labels: [] });
  db.query(`UPDATE events SET has_thumb = 1 WHERE id = ?`).run(gone.id);
  for (const [i, id] of [withThumb.id, without.id, gone.id, null].entries()) insertSample(db, sample(NOW - 10_000 + i, { eventId: id }), NOW);
  db.query(`DELETE FROM events WHERE id = ?`).run(gone.id);
  const byAt = recentSamples(db, cam, "k", NOW).sort((a, b) => a.at - b.at);
  expect(byAt.map((s) => s.thumbEventId)).toEqual([withThumb.id, null, null, null]);
});

test("samples older than 14 days are dropped on the next insert and never returned", () => {
  const db = openDb(":memory:");
  insertSample(db, sample(NOW - SAMPLE_KEEP_MS - 1), NOW - SAMPLE_KEEP_MS);
  insertSample(db, sample(NOW - SAMPLE_KEEP_MS + 1), NOW - SAMPLE_KEEP_MS);
  expect(recentSamples(db, cam, "k", NOW - SAMPLE_KEEP_MS)).toHaveLength(2);
  expect(recentSamples(db, cam, "k", NOW)).toHaveLength(1);
  insertSample(db, sample(NOW), NOW);
  expect((db.query(`SELECT COUNT(*) AS n FROM detect_samples`).get() as { n: number }).n).toBe(2);
});

test("a camera keeps at most 1000 samples, the newest, without touching other cameras", () => {
  const db = openDb(":memory:");
  insertSample(db, sample(NOW - 1, { cameraId: "other" as CameraId }), NOW);
  for (let i = 0; i < SAMPLE_MAX_PER_CAMERA + 5; i++) insertSample(db, sample(NOW - 100_000 + i), NOW);
  const kept = recentSamples(db, cam, "k", NOW);
  expect(kept).toHaveLength(SAMPLE_MAX_PER_CAMERA);
  expect(kept.at(0)!.at).toBe(NOW - 100_000 + SAMPLE_MAX_PER_CAMERA + 4);
  expect(kept.at(-1)!.at).toBe(NOW - 100_000 + 5);
  expect(recentSamples(db, "other" as CameraId, "k", NOW)).toHaveLength(1);
});

test("a corrupt curve is skipped instead of failing the whole read", () => {
  const db = openDb(":memory:");
  insertSample(db, sample(NOW - 1), NOW);
  db.query(`INSERT INTO detect_samples (camera_id, event_id, at_ms, object, curve, mask_key) VALUES (?, NULL, ?, 0, 'oops', 'k')`).run(cam, NOW - 2);
  expect(recentSamples(db, cam, "k", NOW)).toHaveLength(1);
});
