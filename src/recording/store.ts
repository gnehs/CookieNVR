import type { Database } from "bun:sqlite";
import type { CameraId, Segment } from "../types.ts";

interface SegmentRow {
  id: number;
  camera_id: string;
  path: string;
  start_ms: number;
  end_ms: number | null;
  size: number;
}

const toSegment = (r: SegmentRow): Segment => ({
  id: r.id,
  cameraId: r.camera_id as CameraId,
  path: r.path,
  startMs: r.start_ms,
  endMs: r.end_ms,
  size: r.size,
});

const COLUMNS = "id, camera_id, path, start_ms, end_ms, size";

export function getSegment(db: Database, id: number): Segment | null {
  const row = db.query(`SELECT ${COLUMNS} FROM segments WHERE id = ?`).get(id) as SegmentRow | null;
  return row ? toSegment(row) : null;
}

export function allSegments(db: Database): Segment[] {
  return (db.query(`SELECT ${COLUMNS} FROM segments`).all() as SegmentRow[]).map(toSegment);
}

/**
 * Segments overlapping [startMs, endMs), recording ones included.
 *
 * A closed segment reaching past startMs cannot start earlier than startMs minus the camera's longest segment,
 * which keeps the index range as short as the asked range instead of running back to the first recording.
 */
export function segmentsInRange(db: Database, cameraId: CameraId, startMs: number, endMs: number): Segment[] {
  const rows = db
    .query(
      `SELECT ${COLUMNS} FROM segments
       WHERE camera_id = ?1 AND start_ms < ?3 AND end_ms > ?2
         AND start_ms > ?2 - (SELECT MAX(end_ms - start_ms) FROM segments WHERE camera_id = ?1)
       UNION ALL
       SELECT ${COLUMNS} FROM segments WHERE end_ms IS NULL AND camera_id = ?1 AND start_ms < ?3
       ORDER BY start_ms, id`,
    )
    .all(cameraId, startMs, endMs) as SegmentRow[];
  return rows.map(toSegment);
}

/** Distinct 15-minute UTC buckets touched by the camera's segments, as bucket start ms. */
export function quarterHourBuckets(db: Database, cameraId: CameraId): number[] {
  const rows = db
    .query(
      `SELECT start_ms / 900000 AS b FROM segments WHERE camera_id = ?1
       UNION
       SELECT end_ms / 900000 FROM segments WHERE camera_id = ?1 AND end_ms IS NOT NULL`,
    )
    .all(cameraId) as { b: number }[];
  return rows.map((r) => r.b * 900_000);
}

export function insertSegmentIfMissing(db: Database, cameraId: CameraId, path: string, startMs: number, size: number) {
  db.query(`INSERT OR IGNORE INTO segments (camera_id, path, start_ms, size) VALUES (?, ?, ?, ?)`).run(
    cameraId,
    path,
    startMs,
    size,
  );
}

/** Closes a recording segment; a segment already closed keeps its end and size. */
export function closeSegment(db: Database, path: string, endMs: number, size: number) {
  db.query(`UPDATE segments SET end_ms = ?, size = ? WHERE path = ? AND end_ms IS NULL`).run(endMs, size, path);
}

export function updateOpenSize(db: Database, path: string, size: number) {
  db.query(`UPDATE segments SET size = ? WHERE path = ? AND end_ms IS NULL`).run(size, path);
}

export function deleteSegment(db: Database, id: number) {
  db.query(`DELETE FROM segments WHERE id = ?`).run(id);
}

export interface StoredFile {
  id: number;
  path: string;
  size: number;
}

/**
 * Closed segments past their age limit: `eventCutoff` for the ones overlapping an event widened by bufferMs
 * on each side, `continuousCutoff` for the rest. Recording segments are never included.
 *
 * The overlap is computed here, not with a per-segment subquery: the (camera_id, start_ms) index bounds
 * only one side of the overlap, so SQLite walked every earlier event of the camera for every segment
 * (8 cameras with a week of segments and a month of events took 29 s, on the main thread).
 */
export function expiredSegments(db: Database, now: number, bufferMs: number, cutoffs: { eventCutoff: number; continuousCutoff: number }): StoredFile[] {
  const latest = Math.max(cutoffs.eventCutoff, cutoffs.continuousCutoff);
  const segments = db.query(`SELECT id, camera_id, start_ms, end_ms FROM segments WHERE end_ms < ?`).all(latest) as {
    id: number;
    camera_id: string;
    start_ms: number;
    end_ms: number;
  }[];
  if (segments.length === 0) return [];
  const events = db
    .query(`SELECT camera_id, start_ms, COALESCE(end_ms, ?1) AS end_ms FROM events WHERE start_ms < ?2 ORDER BY start_ms`)
    .all(now, latest + bufferMs) as { camera_id: string; start_ms: number; end_ms: number }[];

  // Per camera: event starts in order, and the latest end among the events up to each one.
  const byCamera = new Map<string, { starts: number[]; latestEnd: number[] }>();
  for (const e of events) {
    let c = byCamera.get(e.camera_id);
    if (!c) byCamera.set(e.camera_id, (c = { starts: [], latestEnd: [] }));
    c.starts.push(e.start_ms);
    c.latestEnd.push(Math.max(e.end_ms, c.latestEnd.at(-1) ?? -Infinity));
  }
  const nearEvent = (s: (typeof segments)[number]): boolean => {
    const c = byCamera.get(s.camera_id);
    if (!c) return false;
    // Events starting before the segment's end (widened); one of them overlaps if the latest end reaches the start.
    let lo = 0;
    let hi = c.starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (c.starts[mid]! - bufferMs < s.end_ms) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && c.latestEnd[lo - 1]! + bufferMs > s.start_ms;
  };

  const file = db.query(`SELECT id, path, size FROM segments WHERE id = ?`);
  return segments.filter((s) => s.end_ms < (nearEvent(s) ? cutoffs.eventCutoff : cutoffs.continuousCutoff)).map((s) => file.get(s.id) as StoredFile);
}

/** Closed segments, oldest first, read as they are consumed; do not write to the table while iterating. */
export function oldestSegments(db: Database): Iterable<StoredFile> {
  return db.query(`SELECT id, path, size FROM segments WHERE end_ms IS NOT NULL ORDER BY start_ms, id`).iterate() as Iterable<StoredFile>;
}

export interface RootUsage {
  /** The storagePath the segments were written under: everything before `/<cameraId>/` in the path. */
  root: string;
  cameraId: CameraId;
  bytes: number;
  oldestMs: number;
}

/** The storagePath part of a segment's path, in SQL. */
const ROOT = `substr(path, 1, instr(path, '/' || camera_id || '/') - 1)`;

/**
 * Recorded bytes per camera and per recording location, so a changed storagePath doesn't mix two disks.
 *
 * Reading every path to find its location takes most of the time, and almost every camera has only one. So the
 * locations come from hopping through the path index, and a camera with a single one is summed from an index alone.
 */
export function usageByRoot(db: Database): RootUsage[] {
  type Row = { root: string; camera_id: string; bytes: number; oldest: number };
  const roots = new Map<string, Set<string>>();
  const next = db.query(`SELECT ${ROOT} AS root, camera_id FROM segments WHERE path >= ? ORDER BY path LIMIT 1`);
  for (let from = ""; ; ) {
    const r = next.get(from) as Pick<Row, "root" | "camera_id"> | null;
    if (!r) break;
    let seen = roots.get(r.camera_id);
    if (!seen) roots.set(r.camera_id, (seen = new Set()));
    // "0" is the character after "/": the first path beyond everything in this location's camera directory.
    const beyond = `${r.root}/${r.camera_id}0`;
    // A path outside the layout does not sort under its own location; hopping would never end.
    if (beyond <= from || seen.has(r.root)) return usageByReadingPaths(db);
    seen.add(r.root);
    from = beyond;
  }
  const single = db.query(`SELECT SUM(size) AS bytes, MIN(start_ms) AS oldest FROM segments WHERE camera_id = ?`);
  const out: RootUsage[] = [];
  for (const [camera, seen] of roots) {
    if (seen.size > 1) return usageByReadingPaths(db);
    const r = single.get(camera) as Pick<Row, "bytes" | "oldest">;
    out.push({ root: [...seen][0]!, cameraId: camera as CameraId, bytes: r.bytes, oldestMs: r.oldest });
  }
  // Same order as the query below: binary comparison, not locale.
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return out.sort((a, b) => cmp(a.root, b.root) || cmp(a.cameraId, b.cameraId));
}

function usageByReadingPaths(db: Database): RootUsage[] {
  const rows = db
    .query(
      `SELECT ${ROOT} AS root, camera_id, SUM(size) AS bytes, MIN(start_ms) AS oldest
       FROM segments GROUP BY root, camera_id ORDER BY root, camera_id`,
    )
    .all() as { root: string; camera_id: string; bytes: number; oldest: number }[];
  return rows.map((r) => ({ root: r.root, cameraId: r.camera_id as CameraId, bytes: r.bytes, oldestMs: r.oldest }));
}
