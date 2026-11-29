import type { SensitivitySuggestionDto } from "../api-types.ts";
import { PREVIEW_THRESHOLDS, scoreAtThreshold, SENSITIVITY_PRESETS } from "./config.ts";

/** 建議用到的所有數字 */
export const SUGGESTION = {
  /** 辨識到物件與沒辨識到的動作各要這麼多段才給建議 */
  minPerSide: 10,
  /** 建議至少要濾掉這麼多段，而且至少是沒辨識到物件的這個比例 */
  minSkipped: 3,
  minSkippedShare: 0.2,
  /** 有物件的動作持續強度要比最小面積多出這個倍數才算安全，留給天氣、光線的變化 */
  margin: 1.2,
  /** 只往不靈敏的方向找；像素門檻最高到「低」再加這麼多 */
  thresholdCeiling: SENSITIVITY_PRESETS.low + 15,
  /** 最小面積的候選值（目前值之外，只取比目前大的） */
  minAreas: [0.0075, 0.01, 0.015, 0.02, 0.03, 0.05],
  /** 最多附幾筆給使用者確認的事件縮圖 */
  maxEventIds: 6,
} as const;

/**
 * 一段動作的紀錄：sustained 是 `PREVIEW_THRESHOLDS` 各門檻下，連續兩張動作畫面的分數取小後的歷來最大值。
 * 它在門檻 t、最小面積 a 下會觸發，若且唯若 sustained(t) > a。
 */
export interface DetectSample {
  at: number;
  /** 這段動作辨識到物件 */
  object: boolean;
  sustained: readonly number[];
  /** 事件還在、而且有縮圖時的事件 id */
  thumbEventId: number | null;
}

export interface Setting {
  threshold: number;
  minArea: number;
}

/**
 * 只往不靈敏的方向評估：漏掉的動作不會留下紀錄，所以更靈敏的設定沒有資料可以驗證。
 * 安全的候選要讓每一段有物件的動作都留下（含餘裕），其中濾掉最多沒辨識到物件的動作；
 * 同樣多時改的參數少的優先，再來是變動小的。
 */
export function suggestSensitivity(samples: readonly DetectSample[], current: Setting): SensitivitySuggestionDto {
  const strength = (s: DetectSample, t: number) => scoreAtThreshold(s.sustained, t);
  const live = samples.filter((s) => strength(s, current.threshold) > current.minArea);
  const withObject = live.filter((s) => s.object);
  const empty = live.filter((s) => !s.object);
  const counts = { objects: withObject.length, empty: empty.length };
  if (counts.objects < SUGGESTION.minPerSide || counts.empty < SUGGESTION.minPerSide) return { state: "collecting", ...counts, need: SUGGESTION.minPerSide };

  const thresholds = [current.threshold, ...PREVIEW_THRESHOLDS.filter((t) => t > current.threshold && t <= SUGGESTION.thresholdCeiling)];
  const minAreas = [current.minArea, ...SUGGESTION.minAreas.filter((a) => a > current.minArea)];
  const required = Math.max(SUGGESTION.minSkipped, counts.empty * SUGGESTION.minSkippedShare);

  let best: { threshold: number; minArea: number; skipped: DetectSample[]; changed: number; distance: number } | null = null;
  for (const threshold of thresholds) {
    for (const minArea of minAreas) {
      if (!withObject.every((s) => strength(s, threshold) > minArea * SUGGESTION.margin)) continue;
      const skipped = empty.filter((s) => strength(s, threshold) <= minArea);
      const changed = Number(threshold !== current.threshold) + Number(minArea !== current.minArea);
      const distance = threshold / current.threshold - 1 + (minArea / current.minArea - 1);
      const better =
        !best || skipped.length > best.skipped.length || (skipped.length === best.skipped.length && (changed < best.changed || (changed === best.changed && distance < best.distance)));
      if (better) best = { threshold, minArea, skipped, changed, distance };
    }
  }
  if (!best || best.skipped.length < required) return { state: "none", ...counts };

  const eventIds = best.skipped
    .filter((s) => s.thumbEventId !== null)
    .sort((a, b) => b.at - a.at)
    .slice(0, SUGGESTION.maxEventIds)
    .map((s) => s.thumbEventId!);
  return { state: "suggest", ...counts, skipped: best.skipped.length, threshold: best.threshold, minArea: best.minArea, eventIds };
}
