import { expect, test } from "bun:test";
import { openDb } from "../db.ts";
import type { CameraId } from "../types.ts";
import { segmentsInRange, usageByRoot } from "./store.ts";

const cam = "cam1" as CameraId;

function setup(rows: [camera: string, path: string, startMs: number, endMs: number | null, size?: number][]) {
  const db = openDb(":memory:");
  const q = db.query("INSERT INTO segments (camera_id, path, start_ms, end_ms, size) VALUES (?, ?, ?, ?, ?)");
  for (const [camera, path, startMs, endMs, size] of rows) q.run(camera, path, startMs, endMs, size ?? 1);
  return db;
}

test("a range finds a long segment that started well before it, and the one still recording", () => {
  const db = setup([
    ["cam1", "long", 0, 5_000],
    ["cam1", "short", 1_000, 1_100],
    ["cam1", "in", 4_000, 4_100],
    ["cam1", "recording", 4_050, null],
    ["cam1", "later", 9_000, 9_100],
    ["cam2", "other", 4_000, 4_100],
  ]);
  const paths = (from: number, to: number) => segmentsInRange(db, cam, from, to).map((s) => s.path);
  expect(paths(4_050, 4_200)).toEqual(["long", "in", "recording"]);
  // the end is exclusive on both sides
  expect(paths(5_000, 9_000)).toEqual(["recording"]);
});

test("a camera with only a recording segment still has it in range", () => {
  expect(segmentsInRange(setup([["cam1", "a", 100, null]]), cam, 200, 300).map((s) => s.path)).toEqual(["a"]);
});

test("usage is per camera and location, also when a location lies inside another or a path has no known layout", () => {
  const rows: Parameters<typeof setup>[0] = [
    ["cam1", "/rec/cam1/20260101/000000.mp4", 10, 20, 5],
    ["cam1", "/rec/cam1/20260101/000100.mp4", 20, 30, 6],
    ["cam10", "/rec/cam10/20260101/000000.mp4", 30, null, 7],
  ];
  const single = [
    { root: "/rec", cameraId: "cam1" as CameraId, bytes: 11, oldestMs: 10 },
    { root: "/rec", cameraId: "cam10" as CameraId, bytes: 7, oldestMs: 30 },
  ];
  expect(usageByRoot(setup(rows))).toEqual(single);
  rows.push(["cam1", "/rec/old/cam1/20250101/000000.mp4", 1, 2, 100]);
  const moved = { root: "/rec/old", cameraId: cam, bytes: 100, oldestMs: 1 };
  expect(usageByRoot(setup(rows))).toEqual([...single, moved]);
  rows.push(["cam1", "stray.mp4", 3, 4, 1]);
  expect(usageByRoot(setup(rows))).toEqual([{ root: "", cameraId: cam, bytes: 1, oldestMs: 3 }, ...single, moved]);
});
