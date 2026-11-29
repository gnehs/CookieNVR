import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../db.ts";
import { thumbPath } from "../events/paths.ts";
import { insertEvent, insertEventBoxes, updateEvent } from "../events/store.ts";
import { closeSegment, insertSegmentIfMissing } from "../recording/store.ts";
import type { CameraId } from "../types.ts";
import { createBoxShifts } from "./box-lag.ts";

const CAM = "c1" as CameraId;
const NAME_START = Date.UTC(2026, 0, 1, 12, 0, 0);
const NAME_ERROR = 700;
const LAG = 1_300;
const REAL_START = NAME_START + NAME_ERROR;

const dir = mkdtempSync(join(tmpdir(), "box-lag-"));
const clip = join(dir, "a.mp4");
const db = openDb(":memory:");

async function ffmpeg(args: string[]) {
  const p = Bun.spawn(["ffmpeg", "-v", "error", "-y", ...args]);
  if ((await p.exited) !== 0) throw new Error("ffmpeg failed");
}

/** A white block crossing a noisy picture, so every moment looks different. */
beforeAll(async () => {
  await ffmpeg([
    ...["-f", "lavfi", "-i", "color=c=gray:s=640x360:r=20:d=30,noise=alls=40", "-f", "lavfi", "-i", "color=c=white:s=60x120:r=20:d=30"],
    ...["-filter_complex", "overlay=x='mod(t*75,580)':y=150", "-c:v", "libx264", "-g", "20", "-movflags", "frag_keyframe+empty_moov+default_base_moof", clip],
  ]);
  await utimes(clip, new Date(REAL_START + 30_000), new Date(REAL_START + 30_000));
  insertSegmentIfMissing(db, CAM, clip, NAME_START, 1);
  closeSegment(db, clip, NAME_START + 30_000, 1);
  await mkdir(join(dir, "thumbs"));
  for (const pos of [12, 20]) {
    const x = (pos * 75) % 580;
    const boxes = [{ label: "person", score: 0.9, box: [x / 640, 150 / 360, (x + 60) / 640, 270 / 360] as [number, number, number, number] }];
    const at = REAL_START + pos * 1000 + LAG;
    const event = insertEvent(db, { cameraId: CAM, source: "pixel", startMs: at - 1000, score: 1, labels: ["person"] });
    await ffmpeg(["-ss", String(pos), "-i", clip, "-frames:v", "1", "-vf", "scale=320:180,eq=brightness=0.05:contrast=0.9", thumbPath(dir, event.id)]);
    updateEvent(db, event.id, { hasThumb: true, thumbBoxes: boxes, endMs: at + 5000 });
    insertEventBoxes(db, event.id, at, boxes);
  }
}, 60_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("the shift is the camera's measured lag plus how late the file really starts", async () => {
  const measured: number[] = [];
  const shifts = createBoxShifts({ db, dataDir: dir, env: { ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe" }, onMeasured: (_id, lag) => measured.push(lag) });
  const segmentId = (db.query("SELECT id FROM segments").get() as { id: number }).id;
  const [shift] = await shifts(CAM, [{ segmentId, startMs: NAME_START, open: false, inpointMs: 0, outpointMs: null, coveredMs: 30_000, bytes: 1 }]);
  // Matching runs at 15 fps on 20 fps video: one frame either way.
  expect(Math.abs(measured[0]! - LAG)).toBeLessThanOrEqual(70);
  expect(Math.abs(shift! - (LAG + NAME_ERROR))).toBeLessThanOrEqual(80);
}, 60_000);

test("a camera with nothing to measure from only gets the filename correction", async () => {
  const shifts = createBoxShifts({ db, dataDir: join(dir, "nowhere"), env: { ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe" } });
  const segmentId = (db.query("SELECT id FROM segments").get() as { id: number }).id;
  const [shift] = await shifts(CAM, [{ segmentId, startMs: NAME_START, open: false, inpointMs: 0, outpointMs: null, coveredMs: 30_000, bytes: 1 }]);
  expect(Math.abs(shift! - NAME_ERROR)).toBeLessThanOrEqual(10);
}, 60_000);
