import { describe, expect, test } from "bun:test";
import { PREVIEW_THRESHOLDS } from "./config.ts";
import { SUGGESTION, suggestSensitivity, type DetectSample } from "./sensitivity-suggestion.ts";

const current = { threshold: 25, minArea: 0.005 };

/** 各門檻下的持續強度；fn 收像素門檻 */
const curve = (fn: (t: number) => number) => PREVIEW_THRESHOLDS.map(fn);
const flat = (v: number) => curve(() => v);

let seq = 0;
function sample(object: boolean, sustained: number[], extra: Partial<DetectSample> = {}): DetectSample {
  seq++;
  return { at: seq * 1000, object, sustained, thumbEventId: null, ...extra };
}
const many = (n: number, make: (i: number) => DetectSample) => Array.from({ length: n }, (_, i) => make(i));

/** 12 段強的有物件動作，加上 n 段 minArea 以下才會被濾掉的動作 */
const objects = (n = 12) => many(n, () => sample(true, flat(0.1)));

describe("collecting", () => {
  test("needs ten of each; reports how many it has", () => {
    expect(suggestSensitivity([...objects(9), ...many(12, () => sample(false, flat(0.007)))], current)).toEqual({ state: "collecting", objects: 9, empty: 12, need: SUGGESTION.minPerSide });
    expect(suggestSensitivity([...objects(12), ...many(9, () => sample(false, flat(0.007)))], current)).toMatchObject({ state: "collecting", objects: 12, empty: 9 });
  });

  test("a sample that would not trigger at the current setting is not counted", () => {
    const weak = many(20, () => sample(false, flat(0.004)));
    const wrongThreshold = many(20, () => sample(false, curve((t) => (t <= 15 ? 0.5 : 0.001))));
    expect(suggestSensitivity([...objects(), ...weak, ...wrongThreshold], current)).toMatchObject({ state: "collecting", objects: 12, empty: 0 });
  });

  test("the current setting decides what counts, including a custom threshold between table entries", () => {
    const s = many(12, () => sample(false, curve((t) => (t <= 25 ? 0.02 : 0.001))));
    expect(suggestSensitivity([...objects(), ...s], { threshold: 27, minArea: 0.005 })).toMatchObject({ objects: 12, empty: 12 });
    expect(suggestSensitivity([...objects(), ...s], { threshold: 35, minArea: 0.005 })).toMatchObject({ state: "collecting", empty: 0 });
  });
});

describe("suggest", () => {
  test("raises only the area when the nothing-recognized motion is just above the line", () => {
    const r = suggestSensitivity([...objects(), ...many(12, () => sample(false, flat(0.007)))], current);
    expect(r).toEqual({ state: "suggest", objects: 12, empty: 12, skipped: 12, threshold: 25, minArea: 0.0075, eventIds: [] });
  });

  test("raises only the pixel threshold when the nothing-recognized motion fades at a coarser threshold", () => {
    const flicker = curve((t) => (t <= 25 ? 0.02 : 0.001));
    const r = suggestSensitivity([...objects(), ...many(12, () => sample(false, flicker))], current);
    expect(r).toMatchObject({ state: "suggest", skipped: 12, threshold: 30, minArea: 0.005 });
  });

  test("among equal skips the one with fewer changed settings wins, then the smaller change", () => {
    const either = curve((t) => (t <= 25 ? 0.006 : 0.004));
    const r = suggestSensitivity([...objects(), ...many(12, () => sample(false, either))], current);
    // (30, 0.005) 與 (25, 0.0075) 都濾掉全部且只改一個；門檻 +20% 比面積 +50% 小
    expect(r).toMatchObject({ state: "suggest", skipped: 12, threshold: 30, minArea: 0.005 });
  });

  test("skipping more beats changing less", () => {
    const some = many(6, () => sample(false, flat(0.007)));
    const more = many(6, () => sample(false, flat(0.012)));
    const r = suggestSensitivity([...objects(), ...some, ...more], current);
    expect(r).toMatchObject({ state: "suggest", skipped: 12, minArea: 0.015 });
  });

  test("never goes more sensitive than now, and only considers larger areas than now", () => {
    const r = suggestSensitivity([...objects(), ...many(12, () => sample(false, flat(0.02)))], { threshold: 25, minArea: 0.01 });
    expect(r).toMatchObject({ state: "suggest", threshold: 25, minArea: 0.02 });
    const r2 = suggestSensitivity([...objects(), ...many(12, () => sample(false, flat(0.02)))], { threshold: 35, minArea: 0.005 });
    expect(r2).toMatchObject({ state: "suggest", threshold: 35 });
  });

  test("a custom current threshold is a candidate itself, and the rest come from the table", () => {
    const flicker = curve((t) => (t <= 30 ? 0.02 : 0.001));
    const r = suggestSensitivity([...objects(), ...many(12, () => sample(false, flicker))], { threshold: 28, minArea: 0.005 });
    expect(r).toMatchObject({ state: "suggest", threshold: 35, minArea: 0.005 });
  });

  test("the threshold stops at the cap", () => {
    // 有物件的動作只有 0.03，最小面積加不上去，只剩門檻能濾掉 0.04 的
    const weakObjects = many(12, () => sample(true, flat(0.03)));
    const fadesOnlyPastCap = curve((t) => (t <= SUGGESTION.thresholdCeiling ? 0.04 : 0));
    expect(suggestSensitivity([...weakObjects, ...many(12, () => sample(false, fadesOnlyPastCap))], current)).toEqual({ state: "none", objects: 12, empty: 12 });
    const fadesAtCap = curve((t) => (t < SUGGESTION.thresholdCeiling ? 0.04 : 0));
    expect(suggestSensitivity([...weakObjects, ...many(12, () => sample(false, fadesAtCap))], current)).toMatchObject({ state: "suggest", threshold: SUGGESTION.thresholdCeiling });
  });

  test("lists up to six of the newest skipped events that still have a thumbnail", () => {
    const skipped = many(10, (i) => sample(false, flat(0.007), { at: 10_000 + i, thumbEventId: i === 9 ? null : 100 + i }));
    const r = suggestSensitivity([...objects(), ...skipped], current);
    expect(r).toMatchObject({ state: "suggest", skipped: 10, eventIds: [108, 107, 106, 105, 104, 103] });
  });
});

describe("none", () => {
  test("when a recognized motion is as weak as the nothing-recognized ones", () => {
    const r = suggestSensitivity([...objects(11), sample(true, flat(0.007)), ...many(12, () => sample(false, flat(0.007)))], current);
    expect(r).toEqual({ state: "none", objects: 12, empty: 12 });
  });

  test("a single recognized motion without margin blocks every candidate", () => {
    // 0.0055 > 0.005 會觸發，但不到 0.005 的 1.2 倍：現在的設定本身都沒有餘裕
    const r = suggestSensitivity([...objects(11), sample(true, flat(0.0055)), ...many(12, () => sample(false, flat(0.0052)))], current);
    expect(r).toEqual({ state: "none", objects: 12, empty: 12 });
  });

  test("a recognized motion must clear 1.2 times the candidate area", () => {
    const run = (weakest: number) => suggestSensitivity([...objects(11), sample(true, flat(weakest)), ...many(12, () => sample(false, flat(0.007)))], current);
    // 0.0075 的 1.2 倍是 0.009
    expect(run(0.0091)).toMatchObject({ state: "suggest", minArea: 0.0075 });
    expect(run(0.0089)).toEqual({ state: "none", objects: 12, empty: 12 });
  });

  test("when it would skip too few: at least 3 and at least a fifth of the nothing-recognized", () => {
    // 有物件的動作只有 0.025，最小面積最多提到 0.02，0.04 的不會被濾掉
    const rest = (n: number) => many(n, () => sample(false, flat(0.04)));
    const fewTop = many(3, () => sample(false, flat(0.007)));
    const objects = (n = 12) => many(n, () => sample(true, flat(0.025)));
    // 20 段裡濾掉 3 段 < 4
    expect(suggestSensitivity([...objects(), ...fewTop, ...rest(17)], current)).toMatchObject({ state: "none" });
    // 15 段裡濾掉 3 段 = 3，剛好夠
    expect(suggestSensitivity([...objects(), ...fewTop, ...rest(12)], current)).toMatchObject({ state: "suggest", skipped: 3 });
    // 只濾掉 2 段
    expect(suggestSensitivity([...objects(), ...fewTop.slice(1), ...rest(12)], current)).toMatchObject({ state: "none" });
  });

  test("when there is nothing to skip", () => {
    expect(suggestSensitivity([...objects(), ...many(12, () => sample(false, flat(0.09)))], current)).toEqual({ state: "none", objects: 12, empty: 12 });
  });
});
