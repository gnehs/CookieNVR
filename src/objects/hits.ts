import type { ObjectHit } from "../events/lifecycle.ts";
import type { DetectConfig, MaskPolygon } from "../types.ts";

/** detector 回傳的一個物件；box 是相對於畫面的 0 到 1 座標 (x1, y1, x2, y2) */
export interface Detection {
  label: string;
  score: number;
  box: [number, number, number, number];
}

/** 偶奇規則：點在多邊形內 */
export function insidePolygon(x: number, y: number, poly: MaskPolygon): boolean {
  const pts = poly.points;
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i]!;
    const [xj, yj] = pts[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** 一張辨識結果中算數的物件：關注的類別、超過門檻、框中心不在排除區域（含物件專用的）內 */
export function qualifying(detections: readonly Detection[], detect: Pick<DetectConfig, "labels" | "objectScore" | "masks" | "objectMasks">): Detection[] {
  const watched = new Set(detect.labels);
  const zones = [...detect.masks, ...detect.objectMasks];
  return detections.filter((d) => {
    if (!watched.has(d.label) || d.score < detect.objectScore) return false;
    const cx = (d.box[0] + d.box[2]) / 2;
    const cy = (d.box[1] + d.box[3]) / 2;
    return !zones.some((m) => insidePolygon(cx, cy, m));
  });
}

/** 算數的物件 → 交給事件狀態機的物件：同一類別只留信心最高的一個 */
export function toHits(boxes: readonly Detection[]): ObjectHit[] {
  const best = new Map<string, number>();
  for (const d of boxes) if (d.score > (best.get(d.label) ?? 0)) best.set(d.label, d.score);
  return [...best].map(([label, score]) => ({ label, score }));
}

/** 和起點的框重疊低於這個程度（IoU）就算離開原位，靜止的計時從新位置重來 */
const SAME_SPOT_IOU = 0.6;
/** 和上一張的框重疊到這個程度就當作同一個物件 */
const TRACK_IOU = 0.3;
/** 沒有重疊時，框中心相距在框邊長的這個倍數內，仍當作同一個物件走過來；辨識頻率低時，走路的人兩張之間可能完全不重疊 */
const FOLLOW_RATIO = 2;
/** 框中心移動或邊長變化超過框邊長的這個比例才算動過；原地不動的物件每次辨識的框只差幾個百分點 */
const MOVED_RATIO = 0.15;
/** 在同一個位置待了這麼久的物件當作靜止（停著的車），不算進事件 */
export const STATIONARY_MS = 30_000;
/** 連續這麼多張辨識都沒看到，就忘掉這個物件 */
const FORGET_MISSES = 10;
/** 一台攝影機最多記這麼多個物件 */
const MAX_SPOTS = 64;

type Box = Detection["box"];

function iou(a: Box, b: Box): number {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  const inter = w * h;
  const area = (r: Box) => (r[2] - r[0]) * (r[3] - r[1]);
  return inter / (area(a) + area(b) - inter);
}

/** b 相對於 a 的位移與大小變化，以 a 的邊長為單位；取各方向中最大的 */
function shift(a: Box, b: Box): number {
  const aw = a[2] - a[0] || 1e-6;
  const ah = a[3] - a[1] || 1e-6;
  const dx = Math.abs((b[0] + b[2] - a[0] - a[2]) / 2) / aw;
  const dy = Math.abs((b[1] + b[3] - a[1] - a[3]) / 2) / ah;
  const dw = Math.abs(b[2] - b[0] - aw) / aw;
  const dh = Math.abs(b[3] - b[1] - ah) / ah;
  return Math.max(dx, dy, dw, dh);
}

interface Spot {
  label: string;
  /** 待在這個位置的起點框；只在離開原位時更新，免得緩慢移動被當成原地不動 */
  origin: Box;
  /** 上一次看到的框，用來跟著移動中的物件 */
  last: Box;
  since: number;
  misses: number;
  /** 看到之後框有沒有動過；從沒動過的是畫面上原本就有的東西被誤認（停著的機車被認成人） */
  moved: boolean;
}

/**
 * 一台攝影機的物件記憶，只讓「有在動」的物件算數：
 * - 第一次看到、框還沒動過的不算。同一個誤認（停著的機車被認成人）每張都會出現，等再多張也一樣，
 *   但它的框不會動；真的走進來的人下一張就換了位置。
 * - 同類別、框幾乎沒動、已經在那裡待了 STATIONARY_MS 以上的（停著的車）也不算。
 * 物件辨識是對整張畫面做的，畫面別處一有動作，這些靜止的東西都會被辨識到。
 * 記憶跨事件保留（兩次事件之間沒有辨識，不算沒看到），連續沒看到才忘掉。
 */
export class StationaryFilter {
  private spots: Spot[] = [];

  /** 回傳有在動的物件，同時更新記憶；要看全部的辨識結果（不只關注類別、超過門檻的），信心值在門檻附近跳動才不會被忘掉 */
  moving(detections: readonly Detection[], at: number): Detection[] {
    const matched = new Map<Detection, Spot>();
    const taken = new Set<Spot>();
    // 先配重疊的，再讓沒配到的去找附近的；不然走過停車位旁的人可能搶走停著那台的記憶
    for (const d of detections) {
      let best: Spot | null = null;
      let bestIou = TRACK_IOU;
      for (const s of this.spots) {
        if (s.label !== d.label || taken.has(s)) continue;
        const v = iou(s.last, d.box);
        if (v >= bestIou) [best, bestIou] = [s, v];
      }
      if (best) {
        matched.set(d, best);
        taken.add(best);
      }
    }
    for (const d of detections) {
      if (matched.has(d)) continue;
      let best: Spot | null = null;
      let bestDist = FOLLOW_RATIO;
      for (const s of this.spots) {
        if (s.label !== d.label || taken.has(s)) continue;
        const v = shift(d.box, s.last);
        if (v <= bestDist) [best, bestDist] = [s, v];
      }
      if (best) {
        matched.set(d, best);
        taken.add(best);
      }
    }
    const out: Detection[] = [];
    for (const d of detections) {
      let s = matched.get(d);
      if (!s) {
        s = { label: d.label, origin: d.box, last: d.box, since: at, misses: 0, moved: false };
        this.spots.push(s);
        taken.add(s);
      } else {
        if (shift(s.origin, d.box) > MOVED_RATIO) s.moved = true;
        if (iou(s.origin, d.box) < SAME_SPOT_IOU) [s.origin, s.since] = [d.box, at];
        s.last = d.box;
        s.misses = 0;
      }
      if (s.moved && at - s.since < STATIONARY_MS) out.push(d);
    }
    for (const s of this.spots) if (!taken.has(s)) s.misses++;
    this.spots = this.spots.filter((s) => s.misses < FORGET_MISSES);
    if (this.spots.length > MAX_SPOTS) this.spots = this.spots.sort((a, b) => a.misses - b.misses).slice(0, MAX_SPOTS);
    return out;
  }
}
