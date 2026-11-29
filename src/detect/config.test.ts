import { describe, expect, test } from "bun:test";
import { LIMITS, PREVIEW_THRESHOLDS, scoreAtThreshold, SENSITIVITY_PRESETS } from "./config.ts";

describe("scoreAtThreshold", () => {
  const curve = PREVIEW_THRESHOLDS.map((t) => 1 / t);
  test("門檻在表上就直接用那一點，三個預設檔都在表上", () => {
    for (const t of Object.values(SENSITIVITY_PRESETS)) expect(scoreAtThreshold(curve, t)).toBe(1 / t);
  });
  test("兩點之間線性內插，超出範圍取兩端", () => {
    expect(scoreAtThreshold(curve, 27.5)).toBeCloseTo((1 / 25 + 1 / 30) / 2);
    expect(scoreAtThreshold(curve, 0)).toBe(1);
    expect(scoreAtThreshold(curve, 999)).toBe(1 / 255);
  });
  test("滑桿能選到的範圍都在表內", () => {
    expect(PREVIEW_THRESHOLDS[0]).toBe(LIMITS.threshold.min);
    expect(PREVIEW_THRESHOLDS[PREVIEW_THRESHOLDS.length - 1]).toBe(LIMITS.threshold.max);
  });
});
