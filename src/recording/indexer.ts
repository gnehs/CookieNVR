import type { Database } from "bun:sqlite";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { SEGMENT_SECONDS, type CameraId, type Settings } from "../types.ts";
import { DAY_MS, dayKey, isDayKey, parseSegmentPath, type DayKey } from "./layout.ts";
import { allSegments, closeSegment, deleteSegment, insertSegmentIfMissing, updateOpenSize } from "./store.ts";
import { STALL_MS } from "./worker.ts";

/**
 * The newest file of a camera is still being written unless it has not changed
 * for longer than a full segment plus the stall window; past that, ffmpeg has
 * stopped (recording disabled, camera removed) and no newer file will close it.
 */
export const ABANDONED_MS = SEGMENT_SECONDS * 1000 + STALL_MS;

/** One day directory of one camera. */
interface Listing {
  cameraId: CameraId;
  dir: string;
  /** names of files whose row is already closed */
  done: string[];
  open: { name: string; path: string; startMs: number; mtimeMs: number; size: number }[];
}

export interface Indexer {
  /** Indexes today's and yesterday's (UTC) directories. */
  scanOnce(now: number): Promise<void>;
  /** Full startup reconciliation between disk and the segments table. */
  reconcile(now: number): Promise<void>;
  /** Runs `fn` while no scan or reconcile is in flight, so it cannot be undone by a scan that read the disk earlier. */
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
}

export function createIndexer(deps: { db: Database; settings: () => Settings }): Indexer {
  const { db } = deps;
  const root = () => resolve(deps.settings().storagePath);

  let tail: Promise<unknown> = Promise.resolve();
  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  }

  /**
   * Files whose row is closed, per day directory. A closed row never changes again, so scans skip them: with a
   * thousand files a day per camera, checking and rewriting each one every scan is nearly all the work there is.
   * Only day directories of the latest scan are kept. Whoever deletes a row deletes its file first, so a
   * settled file still on disk always has its row.
   */
  let settled = new Map<string, Set<string>>();

  /** What is on disk; settled files are listed by name only, the rest are checked. */
  async function scan(days: (cameraDays: DayKey[]) => DayKey[], known: ReadonlyMap<string, ReadonlySet<string>>): Promise<Listing[]> {
    const out: Listing[] = [];
    for (const cameraId of await listDir(root())) {
      const cameraPath = join(root(), cameraId);
      const present = (await listDir(cameraPath)).filter(isDayKey);
      for (const day of days(present)) {
        const dir = join(cameraPath, day);
        const listing: Listing = { cameraId: cameraId as CameraId, dir, done: [], open: [] };
        const done = known.get(dir);
        for (const name of await listDir(dir)) {
          if (done?.has(name)) {
            listing.done.push(name);
            continue;
          }
          const path = join(dir, name);
          const parsed = parseSegmentPath(path);
          if (!parsed) continue;
          const st = await stat(path).catch(() => null);
          if (!st?.isFile()) continue;
          listing.open.push({ name, path, startMs: parsed.startMs, mtimeMs: Math.floor(st.mtimeMs), size: st.size });
        }
        out.push(listing);
      }
    }
    return out;
  }

  /** Writes what the scan found and returns the files that are settled now. */
  function apply(found: Listing[], now: number): Map<string, Set<string>> {
    const next = new Map(found.map((l) => [l.dir, new Set(l.done)]));
    db.transaction(() => {
      for (const listings of Map.groupBy(found, (l) => l.cameraId).values()) {
        // <day> and <time>.mp4 both sort by time: the newest file is the largest name in the last directory that has any
        // (the coming days' directories are created ahead of time and stay empty).
        const used = listings.filter((l) => l.done.length + l.open.length > 0);
        if (used.length === 0) continue;
        const last = used.reduce((a, b) => (b.dir > a.dir ? b : a));
        let newest = "";
        for (const name of last.done) if (name > newest) newest = name;
        for (const s of last.open) if (s.name > newest) newest = s.name;
        for (const l of used) {
          for (const s of l.open) {
            insertSegmentIfMissing(db, l.cameraId, s.path, s.startMs, s.size);
            if (l !== last || s.name !== newest || now - s.mtimeMs > ABANDONED_MS) {
              closeSegment(db, s.path, s.mtimeMs, s.size);
              next.get(l.dir)!.add(s.name);
            } else updateOpenSize(db, s.path, s.size);
          }
        }
      }
    })();
    return next;
  }

  const recentDays = (now: number) => new Set([dayKey(now - DAY_MS), dayKey(now)]);

  return {
    exclusive,

    scanOnce: (now) =>
      exclusive(async () => {
        const wanted = recentDays(now);
        settled = apply(await scan((present) => present.filter((d) => wanted.has(d)), settled), now);
      }),

    reconcile: (now) =>
      exclusive(async () => {
        const rows = allSegments(db);
        const closed = new Map<string, Set<string>>();
        for (const s of rows) {
          if (s.endMs === null) continue;
          const dir = dirname(s.path);
          let names = closed.get(dir);
          if (!names) closed.set(dir, (names = new Set()));
          names.add(basename(s.path));
        }
        const found = await scan((present) => present, closed);
        const onDisk = new Map(found.map((l) => [l.dir, new Set([...l.done, ...l.open.map((s) => s.name)])]));
        const missing: number[] = [];
        for (const s of rows) {
          if (onDisk.get(dirname(s.path))?.has(basename(s.path))) continue;
          // Rows outside the current storagePath (it was changed) are checked individually.
          if (!(await stat(s.path).then((st) => st.isFile(), () => false))) missing.push(s.id);
        }
        db.transaction(() => missing.forEach((id) => deleteSegment(db, id)))();
        const wanted = recentDays(now);
        settled = new Map([...apply(found, now)].filter(([dir]) => wanted.has(basename(dir) as DayKey)));
      }),
  };
}

async function listDir(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch {
    return [];
  }
}
