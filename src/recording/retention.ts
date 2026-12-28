import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { readdir, rm, rmdir, statfs } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { EVENT_BUFFER_MS, type Settings } from "../types.ts";
import { thumbPath } from "../events/paths.ts";
import { deleteEventRow, expiredEventIds } from "../events/store.ts";
import { DAY_MS, dayKey, isDayKey } from "./layout.ts";
import { deleteSegment, expiredSegments, oldestSegments, type StoredFile } from "./store.ts";

export type FreeBytes = (path: string) => Promise<number>;

export const statfsFreeBytes: FreeBytes = async (path) => {
  const s = await statfs(path);
  return s.bavail * s.bsize;
};

export interface RetentionResult {
  deleted: number;
  freedBytes: number;
  /** 超過事件保留天數而刪除的事件（含縮圖） */
  events: number;
}

export interface Retention {
  runOnce(now: number): Promise<RetentionResult>;
}

export function createRetention(deps: {
  db: Database;
  settings: () => Settings;
  /** 縮圖在 <dataDir>/thumbs */
  dataDir: string;
  freeBytes?: FreeBytes;
  /** st_dev；路徑不存在時丟出錯誤 */
  dev?: (path: string) => number;
}): Retention {
  const { db } = deps;
  const freeBytes = deps.freeBytes ?? statfsFreeBytes;
  const dev = deps.dev ?? ((p: string) => statSync(p).dev);

  return {
    async runOnce(now) {
      const { storagePath, retention } = deps.settings();
      const expiredFiles = expiredSegments(db, now, EVENT_BUFFER_MS, {
        eventCutoff: now - retention.eventDays * DAY_MS,
        continuousCutoff: now - retention.continuousDays * DAY_MS,
      });
      const doomed = new Map<number, StoredFile>(expiredFiles.map((f) => [f.id, f]));

      // Only segments on the recording disk free space there; ones left under an old storagePath on
      // another disk wait for their age limit. Deleting the age-expired segments frees space too.
      const onRecordingDisk = sameDiskAs(resolve(storagePath), dev);
      let deficit = retention.minFreeBytes - (await freeBytes(resolve(storagePath)));
      for (const f of doomed.values()) if (onRecordingDisk(f.path)) deficit -= f.size;
      if (deficit > 0) {
        for (const f of oldestSegments(db)) {
          if (doomed.has(f.id) || !onRecordingDisk(f.path)) continue;
          doomed.set(f.id, f);
          deficit -= f.size;
          if (deficit <= 0) break;
        }
      }

      let freedBytes = 0;
      for (const c of doomed.values()) {
        await rm(c.path, { force: true });
        deleteSegment(db, c.id);
        freedBytes += c.size;
      }
      await removeEmptyPastDayDirs(storagePath, now);

      // 事件本身與縮圖照事件保留天數；縮圖先刪，中斷時留下的是沒有縮圖的事件而不是孤兒檔
      const expired = expiredEventIds(db, now - retention.eventDays * DAY_MS);
      for (const id of expired) {
        await rm(thumbPath(deps.dataDir, id), { force: true });
        deleteEventRow(db, id);
      }
      return { deleted: doomed.size, freedBytes, events: expired.length };
    },
  };
}

/** Segment paths are <root>/<camera>/<day>/<file>; the device is looked up once per root. */
function sameDiskAs(storagePath: string, dev: (path: string) => number): (segmentPath: string) => boolean {
  const devOf = new Map<string, number | null>();
  const lookup = (path: string) => {
    if (!devOf.has(path)) {
      try {
        devOf.set(path, dev(path));
      } catch {
        devOf.set(path, null);
      }
    }
    return devOf.get(path)!;
  };
  const target = lookup(storagePath);
  return (segmentPath) => {
    const root = dirname(dirname(dirname(segmentPath)));
    return root === storagePath || (target !== null && lookup(root) === target);
  };
}

/** Today's and tomorrow's directories are pre-created for ffmpeg and must survive while empty. */
async function removeEmptyPastDayDirs(storagePath: string, now: number) {
  const root = resolve(storagePath);
  const today = dayKey(now);
  for (const camera of await readdir(root).catch(() => [] as string[])) {
    for (const day of await readdir(join(root, camera)).catch(() => [] as string[])) {
      if (!isDayKey(day) || day >= today) continue;
      // rmdir refuses non-empty directories, which is exactly the check we want.
      await rmdir(join(root, camera, day)).catch(() => {});
    }
  }
}
