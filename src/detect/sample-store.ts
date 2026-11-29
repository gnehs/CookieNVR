import type { Database } from "bun:sqlite";
import type { CameraId, MaskPolygon } from "../types.ts";
import type { DetectSample } from "./sensitivity-suggestion.ts";

/** 樣本只留這麼久，也是建議參考的期間 */
export const SAMPLE_KEEP_MS = 14 * 24 * 3600_000;
/** 每台最多留這麼多筆，超過的刪最舊的 */
export const SAMPLE_MAX_PER_CAMERA = 1000;

/** 排除區域的指紋；改了排除區域，舊樣本的分數就不能拿來評估新的設定 */
export const maskKeyOf = (masks: readonly MaskPolygon[]): string => Bun.hash(JSON.stringify(masks)).toString(36);

export interface NewSample {
  cameraId: CameraId;
  eventId: number | null;
  atMs: number;
  object: boolean;
  sustained: readonly number[];
  maskKey: string;
}

/** 寫入一筆並順手清掉過期與超量的；now 是現在的時間 */
export function insertSample(db: Database, s: NewSample, now: number): void {
  db.transaction(() => {
    db.query(`INSERT INTO detect_samples (camera_id, event_id, at_ms, object, curve, mask_key) VALUES (?, ?, ?, ?, ?, ?)`).run(
      s.cameraId,
      s.eventId,
      s.atMs,
      s.object ? 1 : 0,
      JSON.stringify(s.sustained),
      s.maskKey,
    );
    db.query(`DELETE FROM detect_samples WHERE camera_id = ? AND at_ms < ?`).run(s.cameraId, now - SAMPLE_KEEP_MS);
    db.query(
      `DELETE FROM detect_samples WHERE camera_id = ?1 AND id NOT IN (SELECT id FROM detect_samples WHERE camera_id = ?1 ORDER BY at_ms DESC, id DESC LIMIT ?2)`,
    ).run(s.cameraId, SAMPLE_MAX_PER_CAMERA);
  })();
}

function parseCurve(raw: string): number[] | null {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) && v.every((n) => typeof n === "number" && Number.isFinite(n)) ? (v as number[]) : null;
  } catch {
    return null;
  }
}

/**
 * 這台最近的樣本，只取排除區域指紋相同的，由新到舊。eventId 只在那筆事件還在、而且有縮圖時才給，
 * 建議用它挑出給使用者確認的縮圖。
 */
export function recentSamples(db: Database, cameraId: CameraId, maskKey: string, now: number): DetectSample[] {
  const rows = db
    .query(
      `SELECT s.at_ms, s.object, s.curve, CASE WHEN e.has_thumb = 1 THEN e.id END AS thumb_event
       FROM detect_samples s LEFT JOIN events e ON e.id = s.event_id
       WHERE s.camera_id = ? AND s.mask_key = ? AND s.at_ms >= ?
       ORDER BY s.at_ms DESC, s.id DESC`,
    )
    .all(cameraId, maskKey, now - SAMPLE_KEEP_MS) as { at_ms: number; object: number; curve: string; thumb_event: number | null }[];
  return rows.flatMap((r) => {
    const sustained = parseCurve(r.curve);
    return sustained ? [{ at: r.at_ms, object: r.object === 1, sustained, thumbEventId: r.thumb_event }] : [];
  });
}
