/**
 * How far detection timestamps trail the recording, so boxes burned into a clip sit on the subject. Two parts, both
 * measured rather than configured:
 * - a segment's filename has whole seconds only, so the file really starts up to about a second after it;
 * - `at` of a detection is when the sub stream's JPEG reached the main process, which trails the main stream by an
 *   amount that is steady per camera (0.6 to 2.6 s on the production cameras).
 */

import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import type { EventBoxDto } from "../api-types.ts";
import type { Env } from "../env.ts";
import { thumbPath } from "../events/paths.ts";
import { getSegment, segmentsInRange } from "../recording/store.ts";
import type { CameraId } from "../types.ts";
import type { PlanPart } from "./plan.ts";

const W = 320;
const H = 180;
const FPS = 15;
const SEARCH_BEFORE_MS = 8_000;
const SEARCH_AFTER_MS = 2_000;
/** The best frame must stand out from the typical one; in a scene that hardly changes no frame tells the time. */
const MAX_BEST_TO_MEDIAN = 0.75;
/** A camera's lag is the median of this many events, looked for among the newest MAX_TRIED. */
const WANTED = 3;
const MAX_TRIED = 8;
const REMEASURE_MS = 3600_000;
/** Beyond this the file's mtime is not when its last frame was written (copied or moved recordings). */
const MAX_NAME_ERROR_MS = 2_000;
const SPAWN_TIMEOUT_MS = 30_000;

export interface BoxLagDeps {
  db: Database;
  dataDir: string;
  env: Pick<Env, "ffmpegBin" | "ffprobeBin">;
  now?: () => number;
  onMeasured?: (cameraId: CameraId, lagMs: number, events: number) => void;
}

/** For each part of a clip: how much earlier on that part's timeline a box belongs than its detection time says. */
export type BoxShifts = (cameraId: CameraId, parts: readonly PlanPart[]) => Promise<number[]>;

interface Candidate {
  id: number;
  atMs: number;
  boxes: string;
}

async function output(cmd: string[]): Promise<Uint8Array> {
  const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: SPAWN_TIMEOUT_MS, killSignal: "SIGKILL" });
  const bytes = new Uint8Array(await new Response(p.stdout).arrayBuffer());
  await p.exited;
  return bytes;
}

async function grayFrames(ffmpeg: string, input: string[], filter: string): Promise<Uint8Array[]> {
  const raw = await output([ffmpeg, "-v", "error", "-nostdin", "-threads", "2", ...input, "-an", "-vf", `${filter}scale=${W}:${H},format=gray`, "-f", "rawvideo", "pipe:1"]);
  return Array.from({ length: Math.floor(raw.length / (W * H)) }, (_, i) => raw.subarray(i * W * H, (i + 1) * W * H));
}

/** The union of the boxes plus a quarter around it: what moved is inside, and the background only dilutes it. */
function regionOf(boxes: readonly Pick<EventBoxDto, "box">[]): number[] {
  const x1 = Math.min(...boxes.map((b) => b.box[0]));
  const y1 = Math.min(...boxes.map((b) => b.box[1]));
  const x2 = Math.max(...boxes.map((b) => b.box[2]));
  const y2 = Math.max(...boxes.map((b) => b.box[3]));
  const padX = (x2 - x1) / 4;
  const padY = (y2 - y1) / 4;
  const out: number[] = [];
  for (let y = Math.max(0, Math.floor((y1 - padY) * H)); y < Math.min(H, Math.ceil((y2 + padY) * H)); y++) {
    for (let x = Math.max(0, Math.floor((x1 - padX) * W)); x < Math.min(W, Math.ceil((x2 + padX) * W)); x++) out.push(y * W + x);
  }
  return out;
}

/** Zero mean, unit deviation: the two streams differ in brightness and contrast. */
function normalized(frame: Uint8Array, region: readonly number[]): Float32Array {
  const v = Float32Array.from(region, (i) => frame[i]!);
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  const std = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length) || 1;
  return v.map((x) => (x - mean) / std);
}

const difference = (a: Float32Array, b: Float32Array) => a.reduce((n, x, i) => n + Math.abs(x - b[i]!), 0) / a.length;
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

export function createBoxShifts(deps: BoxLagDeps): BoxShifts {
  const now = deps.now ?? Date.now;
  const cache = new Map<CameraId, { lagMs: number; at: number }>();

  /** How long after its filename's time the file really starts, from when the last byte was written and how long it runs. */
  async function nameError(path: string, startMs: number): Promise<number> {
    const text = await output([deps.env.ffprobeBin, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path]);
    const seconds = Number(new TextDecoder().decode(text));
    if (!(seconds > 0)) return 0;
    const error = (await stat(path)).mtimeMs - seconds * 1000 - startMs;
    return error > 0 && error <= MAX_NAME_ERROR_MS ? Math.round(error) : 0;
  }

  /**
   * A boxed thumbnail is the very sub stream frame detection saw, and event_boxes says when. Find the most similar
   * main stream frame around then; the difference, less that file's name error, is the camera's lag.
   */
  async function measure(cameraId: CameraId, c: Candidate): Promise<number | null> {
    const thumb = thumbPath(deps.dataDir, c.id);
    if (!existsSync(thumb)) return null;
    const [frame] = await grayFrames(deps.env.ffmpegBin, ["-i", thumb], "");
    if (!frame) return null;
    const region = regionOf(JSON.parse(c.boxes) as EventBoxDto[]);
    const target = normalized(frame, region);
    const from = c.atMs - SEARCH_BEFORE_MS;
    const to = c.atMs + SEARCH_AFTER_MS;
    const scores: { wallMs: number; score: number; path: string; startMs: number }[] = [];
    for (const s of segmentsInRange(deps.db, cameraId, from, to)) {
      const inpoint = Math.max(0, from - s.startMs);
      const length = Math.min(to, s.endMs ?? to) - (s.startMs + inpoint);
      if (length <= 0 || !existsSync(s.path)) continue;
      const frames = await grayFrames(deps.env.ffmpegBin, ["-ss", String(inpoint / 1000), "-t", String(length / 1000), "-i", s.path], `fps=${FPS},`);
      frames.forEach((f, i) => scores.push({ wallMs: s.startMs + inpoint + (i * 1000) / FPS, score: difference(target, normalized(f, region)), path: s.path, startMs: s.startMs }));
    }
    if (scores.length < FPS) return null;
    const best = scores.reduce((a, b) => (b.score < a.score ? b : a));
    if (best === scores[0] || best === scores.at(-1)) return null;
    if (best.score > median(scores.map((s) => s.score)) * MAX_BEST_TO_MEDIAN) return null;
    return Math.round(c.atMs - best.wallMs - (await nameError(best.path, best.startMs)));
  }

  async function cameraLag(cameraId: CameraId): Promise<number> {
    const known = cache.get(cameraId);
    if (known && now() - known.at < REMEASURE_MS) return known.lagMs;
    const candidates = deps.db
      .query(
        `SELECT e.id, MIN(b.at_ms) AS atMs, e.thumb_boxes AS boxes
         FROM events e JOIN event_boxes b ON b.event_id = e.id AND b.boxes = e.thumb_boxes
         WHERE e.camera_id = ? AND e.thumb_boxes IS NOT NULL AND e.has_thumb = 1
         GROUP BY e.id HAVING COUNT(*) = 1 ORDER BY e.id DESC LIMIT ?`,
      )
      .all(cameraId, MAX_TRIED) as Candidate[];
    const lags: number[] = [];
    for (const c of candidates) {
      const lag = await measure(cameraId, c);
      if (lag !== null) lags.push(lag);
      if (lags.length === WANTED) break;
    }
    // Nothing measurable this time: an older figure for this camera still beats none.
    if (lags.length === 0) return known?.lagMs ?? 0;
    const lagMs = Math.max(0, median(lags));
    cache.set(cameraId, { lagMs, at: now() });
    deps.onMeasured?.(cameraId, lagMs, lags.length);
    return lagMs;
  }

  return async (cameraId, parts) => {
    const lagMs = await cameraLag(cameraId);
    return Promise.all(
      parts.map(async (p) => {
        const segment = getSegment(deps.db, p.segmentId);
        return lagMs + (segment ? await nameError(segment.path, segment.startMs).catch(() => 0) : 0);
      }),
    );
  };
}
