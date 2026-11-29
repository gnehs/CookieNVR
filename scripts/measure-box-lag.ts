// 量事件影片的物件框比畫面晚多少：`bun measure-box-lag.ts [資料目錄=/data] [最多幾筆=40]`。只讀資料庫、縮圖與錄影。
// 有框的事件縮圖就是辨識用的那張子碼流畫面，event_boxes 記著它的時間 at；在主碼流錄影 at 前後找框內最像的一格，
// at 減去那一格的牆上時間（檔名時間＋檔內位置，和匯出用同一套換算）就是偏移，正值代表框落後。
// 只依賴 Bun 與 ffmpeg，可以直接 `docker cp` 進正在跑的容器執行。
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";

const W = 320;
const H = 180;
const FPS = 15;
/** 往 at 之前、之後各找這麼久 */
const BEFORE_MS = 8_000;
const AFTER_MS = 2_000;
/** 最像的一格要明顯比一般的格子像，場景幾乎不動時量不出時間 */
const MAX_BEST_TO_MEDIAN = 0.75;

const dataDir = process.argv[2] ?? process.env.DATA_DIR ?? "/data";
const limit = Number(process.argv[3] ?? 40);
const ffmpeg = process.env.FFMPEG_BIN || "ffmpeg";
const ffprobe = process.env.FFPROBE_BIN || "ffprobe";

type Box = [number, number, number, number];
interface Candidate {
  id: number;
  camera: string;
  name: string;
  atMs: number;
  boxes: string;
}
interface Segment {
  path: string;
  start_ms: number;
  end_ms: number | null;
}

async function output(cmd: string[]): Promise<Uint8Array> {
  const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const bytes = new Uint8Array(await new Response(p.stdout).arrayBuffer());
  await p.exited;
  return bytes;
}

async function grayFrames(input: string[], filter: string): Promise<Uint8Array[]> {
  const raw = await output([ffmpeg, "-v", "error", "-nostdin", ...input, "-an", "-vf", `${filter}scale=${W}:${H},format=gray`, "-f", "rawvideo", "pipe:1"]);
  return Array.from({ length: Math.floor(raw.length / (W * H)) }, (_, i) => raw.subarray(i * W * H, (i + 1) * W * H));
}

/** 框的聯集往外放寬四分之一：動的東西在框裡，背景只會稀釋差異 */
function regionOf(boxes: { box: Box }[]): number[] {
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

/** 扣掉平均、除以標準差，兩個碼流的亮度與對比不同也能比 */
function normalized(frame: Uint8Array, region: number[]): Float32Array {
  const v = Float32Array.from(region, (i) => frame[i]!);
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  const std = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length) || 1;
  return v.map((x) => (x - mean) / std);
}

const difference = (a: Float32Array, b: Float32Array) => a.reduce((n, x, i) => n + Math.abs(x - b[i]!), 0) / a.length;
const quantile = (values: number[], q: number) => [...values].sort((a, b) => a - b)[Math.round(q * (values.length - 1))]!;
const sec = (ms: number) => (ms / 1000).toFixed(2);

/** 這段實際開始比檔名時間晚多少：寫完的檔案用修改時間減長度推回實際開始 */
async function nameError(s: Segment): Promise<number | null> {
  if (s.end_ms === null) return null;
  const seconds = Number(new TextDecoder().decode(await output([ffprobe, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", s.path])));
  if (!(seconds > 0)) return null;
  return Math.round((await stat(s.path)).mtimeMs - seconds * 1000 - s.start_ms);
}

const db = new Database(join(dataDir, "cookienvr.db"), { readonly: true });
db.run("PRAGMA busy_timeout = 5000");
const candidates = db
  .query(
    `SELECT e.id, e.camera_id AS camera, COALESCE(json_extract(c.config, '$.name'), e.camera_id) AS name, MIN(b.at_ms) AS atMs, e.thumb_boxes AS boxes
     FROM events e JOIN event_boxes b ON b.event_id = e.id AND b.boxes = e.thumb_boxes LEFT JOIN cameras c ON c.id = e.camera_id
     WHERE e.thumb_boxes IS NOT NULL AND e.has_thumb = 1 AND e.end_ms IS NOT NULL
     GROUP BY e.id HAVING COUNT(*) = 1 ORDER BY e.id DESC`,
  )
  .all() as Candidate[];
const segmentsAround = db.query(`SELECT path, start_ms, end_ms FROM segments WHERE camera_id = ?1 AND start_ms < ?3 AND COALESCE(end_ms, ?3) > ?2 ORDER BY start_ms`);

const results = new Map<string, { offset: number; nameError: number | null }[]>();
const skipped = new Map<string, number>();
const skip = (why: string) => skipped.set(why, (skipped.get(why) ?? 0) + 1);
let measured = 0;

for (const c of candidates) {
  if (measured >= limit) break;
  const thumbPath = join(dataDir, "thumbs", `${c.id}.jpg`);
  const from = c.atMs - BEFORE_MS;
  const to = c.atMs + AFTER_MS;
  const segments = (segmentsAround.all(c.camera, from, to) as Segment[]).filter((s) => existsSync(s.path));
  const [thumb] = existsSync(thumbPath) ? await grayFrames(["-i", thumbPath], "") : [];
  if (!thumb || segments.length === 0) {
    skip("縮圖或錄影已經不在");
    continue;
  }
  const region = regionOf(JSON.parse(c.boxes) as { box: Box }[]);
  const target = normalized(thumb, region);
  const scores: { wallMs: number; score: number; segment: Segment }[] = [];
  for (const s of segments) {
    const inpoint = Math.max(0, from - s.start_ms);
    const length = Math.min(to, s.end_ms ?? to) - (s.start_ms + inpoint);
    if (length <= 0) continue;
    const frames = await grayFrames(["-ss", sec(inpoint), "-t", sec(length), "-i", s.path], `fps=${FPS},`);
    frames.forEach((f, i) => scores.push({ wallMs: s.start_ms + inpoint + (i * 1000) / FPS, score: difference(target, normalized(f, region)), segment: s }));
  }
  if (scores.length < FPS) {
    skip("讀不到錄影畫面");
    continue;
  }
  const best = scores.reduce((a, b) => (b.score < a.score ? b : a));
  if (best === scores[0] || best === scores.at(-1)) {
    skip("最像的一格在搜尋範圍邊緣");
    continue;
  }
  if (best.score > quantile(scores.map((s) => s.score), 0.5) * MAX_BEST_TO_MEDIAN) {
    skip("畫面變化太小，分不出是哪一格");
    continue;
  }
  const row = { offset: Math.round(c.atMs - best.wallMs), nameError: await nameError(best.segment) };
  if (!results.has(c.name)) results.set(c.name, []);
  results.get(c.name)!.push(row);
  measured++;
  console.log(`事件 ${c.id}\t${c.name}\t框落後 ${sec(row.offset)} 秒\t檔名時間誤差 ${row.nameError === null ? "?" : sec(row.nameError)} 秒`);
}

console.log(`\n有框的事件 ${candidates.length} 筆，量到 ${measured} 筆`);
for (const [why, n] of skipped) console.log(`  略過 ${n} 筆：${why}`);
const summary = (values: number[]) => `中位數 ${sec(quantile(values, 0.5))} 秒（10% 到 90%：${sec(quantile(values, 0.1))} 到 ${sec(quantile(values, 0.9))}）`;
for (const [name, rows] of results) {
  console.log(`\n${name}（${rows.length} 筆）`);
  console.log(`  框落後：${summary(rows.map((r) => r.offset))}`);
  const known = rows.filter((r) => r.nameError !== null);
  if (!known.length) continue;
  console.log(`  檔名時間誤差：${summary(known.map((r) => r.nameError!))}`);
  // 錄影實際比檔名晚開始，框就多落後這麼多；扣掉它之後剩下的是子碼流辨識畫面本身的延遲
  console.log(`  扣掉檔名誤差後：${summary(known.map((r) => r.offset - r.nameError!))}`);
}
