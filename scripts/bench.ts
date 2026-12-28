// 熱路徑的效能基準：`bun scripts/bench.ts [原始碼根目錄] [只跑名稱含這段字的項目]`。
// 根目錄可以指向另一個 worktree，拿同一份資料比較兩個版本；每列的 digest 是輸出的雜湊，兩版應該相同。
// 資料規模：8 台攝影機、每分鐘一段錄影，連續錄影 7 天、事件前後的片段 30 天，每台每天 100 筆事件。
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? join(import.meta.dir, ".."));
const only = process.argv[3] ?? "";
const load = (path: string) => import(join(root, "src", path));

const CAMERAS = 8;
const DAYS = 30;
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 18, 12, 0, 30);
const dir = mkdtempSync(join(tmpdir(), "cookienvr-bench-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

const { openDb } = await load("db.ts");
const { defaultSettings } = await load("types.ts");
const { segmentPath } = await load("recording/layout.ts");
const db = openDb(join(dir, "bench.db"));
const settings = defaultSettings(dir);
settings.retention.continuousDays = 7;
settings.retention.eventDays = DAYS;
const cams = Array.from({ length: CAMERAS }, (_, i) => `cam${i}`);
const lastStart = Math.floor(NOW / 60_000) * 60_000;

db.transaction(() => {
  const seg = db.query("INSERT INTO segments (camera_id, path, start_ms, end_ms, size) VALUES (?, ?, ?, ?, ?)");
  for (let m = DAYS * 1440; m >= 0; m--) {
    const start = lastStart - m * 60_000;
    // 保留期清理跑過之後的樣子：7 天前只剩事件前後的片段（事件每 14.4 分鐘一筆）
    if (m > 7 * 1440 && (m * 60_000) % (DAY / 100) > 80_000) continue;
    for (const c of cams) seg.run(c, segmentPath(settings.storagePath, c, start), start, m === 0 ? null : start + 59_500, 1000);
  }
  const ev = db.query("INSERT INTO events (camera_id, source, start_ms, end_ms, score, labels) VALUES (?, 'pixel', ?, ?, 0.1, ?)");
  for (let i = DAYS * 100; i > 0; i--) {
    for (const [k, c] of cams.entries()) ev.run(c, NOW - i * (DAY / 100) + k, NOW - i * (DAY / 100) + k + 20_000, i % 3 ? '["person"]' : "[]");
  }
})();

interface Case {
  name: string;
  /** 每次取樣呼叫幾次 */
  inner?: number;
  run(): unknown;
}
const cases: Case[] = [];
const add = (name: string, run: () => unknown, inner = 1) => {
  if (name.includes(only)) cases.push({ name, run, inner });
};

if ("indexer.scan".includes(only) || only.startsWith("indexer")) {
  // 掃描只看今天和昨天的目錄，所以只需要這兩天的檔案真的存在
  const since = Math.floor(NOW / DAY) * DAY - DAY;
  for (const c of cams) {
    for (let start = since; start <= lastStart; start += 60_000) {
      const path = segmentPath(settings.storagePath, c, start);
      if (start % DAY === 0) mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "x");
      const end = Math.min(NOW, start + 59_500) / 1000;
      utimesSync(path, end, end);
    }
  }
  const { createIndexer } = await load("recording/indexer.ts");
  const own = openDb(join(dir, "indexer.db"));
  const indexer = createIndexer({ db: own, settings: () => settings });
  await indexer.scanOnce(NOW);
  const state = own.query("SELECT COUNT(*) n, COUNT(end_ms) closed, SUM(end_ms) ends, SUM(size) size FROM segments");
  add("indexer.scan", async () => (await indexer.scanOnce(NOW), state.get()));
  add("indexer.reconcile", async () => (await indexer.reconcile(NOW), state.get()));
}
{
  const { createRetention } = await load("recording/retention.ts");
  const retention = createRetention({ db, settings: () => settings, dataDir: dir, freeBytes: async () => Number.MAX_SAFE_INTEGER });
  await retention.runOnce(NOW);
  add("retention.idle", () => retention.runOnce(NOW));
}
{
  const s = await load("recording/store.ts");
  add("segments.recent-hour", () => s.segmentsInRange(db, "cam3", NOW - 3_600_000, NOW), 5);
  add("segments.middle-hour", () => s.segmentsInRange(db, "cam3", NOW - 15 * DAY, NOW - 15 * DAY + 3_600_000), 5);
  add("segments.recent-day", () => s.segmentsInRange(db, "cam3", NOW - DAY, NOW), 5);
  add("storage.usage", () => s.usageByRoot(db));
  const { recordingRoutes } = await load("recording/routes.ts");
  const days = recordingRoutes({ db, purgeOrphans: async () => ({}) }).find((r: { path: string }) => r.path.endsWith("/days"));
  const url = new URL("http://x/api/cameras/cam3/days?tz=Asia/Taipei");
  add("recordings.days", async () => (await days.handler({ url, params: { id: "cam3" } })).json());
}
{
  const s = await load("events/store.ts");
  const q = { labels: null, startMs: NOW - DAY, endMs: NOW, limit: 1000 };
  add("events.camera-day", () => s.queryEvents(db, { ...q, cameraId: "cam3" }), 5);
  add("events.all-day", () => s.queryEvents(db, { ...q, cameraId: null }), 5);
  add("events.active", () => s.activeEvents(db), 5);
  add("events.page", () => s.eventsBefore(db, { cameraId: "cam3", labels: null, before: NOW, limit: 50 }), 5);
}
{
  const { MotionDetector, FRAME_BYTES } = await load("detect/motion.ts");
  // 固定的雜訊畫面，加上一塊會移動的亮區
  let seed = 1;
  const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const frames = Array.from({ length: 8 }, (_, f) => {
    const g = new Uint8Array(FRAME_BYTES);
    for (let i = 0; i < g.length; i++) g[i] = 90 + rand() * 12 + (i % 320 > f * 20 && i % 320 < f * 20 + 40 && i > 20_000 && i < 40_000 ? 90 : 0);
    return g;
  });
  const params = { threshold: 25, minArea: 0.005 };
  for (const [name, masks, preview] of [
    ["motion.frame", [], false],
    ["motion.masked", [{ points: [[0, 0], [0.4, 0], [0.4, 0.5], [0, 0.5]] }], false],
    ["motion.preview", [], true],
  ] as const) {
    add(name, () => {
      const d = new MotionDetector();
      d.setMasks(masks);
      let out: unknown[] = [];
      for (let i = 0; i < 40; i++) out.push(d.process(frames[i % 8]!, params, preview));
      return out;
    });
  }
}
{
  const { JpegSplitter } = await load("detect/protocol.ts");
  const { encodeMsg, MsgReader } = await load("workers/framing.ts");
  const jpeg = new Uint8Array(120_000).map((_, i) => (i * 31) % 251);
  jpeg.set([0xff, 0xd8]);
  jpeg.set([0xff, 0xd9], jpeg.length - 2);
  const feed = (r: { push(c: Uint8Array): unknown[] }, bytes: Uint8Array) => {
    let n = 0;
    for (let i = 0; i < 10; i++) for (let p = 0; p < bytes.length; p += 8192) n += r.push(bytes.subarray(p, p + 8192)).length;
    return n;
  };
  add("jpeg.split", () => feed(new JpegSplitter(), jpeg));
  const framed = encodeMsg(2, jpeg);
  add("framing.read", () => feed(new MsgReader(), framed));
}
{
  const { chacha20Poly1305 } = await load("homekit/chacha.ts");
  const key = new Uint8Array(32).fill(7);
  const nonce = new Uint8Array(12).fill(3);
  const data = new Uint8Array(256 * 1024).map((_, i) => i * 13);
  add("homekit.encrypt-256k", () => {
    const out: string[] = [];
    // HAP 每 1024 位元組一個訊框
    const h = new Bun.CryptoHasher("md5");
    for (let p = 0; p < data.length; p += 1024) {
      const c = chacha20Poly1305(key, nonce, false).setAAD(new Uint8Array([0, 4]));
      h.update(c.update(data.subarray(p, p + 1024)));
      c.final();
      h.update(c.getAuthTag());
    }
    out.push(h.digest("hex"));
    return out;
  });
}
{
  const { createSettingsStore, createCameraStore } = await load("stores/index.ts");
  const store = createSettingsStore(db, dir);
  add("stores.settings-get", () => ({ ...store.get(), storagePath: "" }), 200);
  const cameras = createCameraStore(db, () => 0);
  const cam = cameras.create({ name: "a", enabled: true, connection: { type: "tapo", host: "h", username: "u", password: "p" }, record: { enabled: true, audio: true, direct: false } });
  add("stores.camera-get", () => cameras.get(cam.id)?.config, 200);
}

const digest = (v: unknown) => Bun.hash(JSON.stringify(v).replaceAll(dir, "")).toString(36).slice(0, 8);
for (const c of cases) {
  const inner = c.inner ?? 1;
  const first = digest(await c.run());
  const times: number[] = [];
  const until = performance.now() + 700;
  let mismatches = 0;
  while (times.length < 3 || (performance.now() < until && times.length < 200)) {
    const t0 = performance.now();
    let r: unknown;
    for (let i = 0; i < inner; i++) {
      r = c.run();
      if (r instanceof Promise) r = await r;
    }
    times.push((performance.now() - t0) / inner);
    if (digest(r) !== first) mismatches++;
  }
  times.sort((a, b) => a - b);
  console.log(JSON.stringify({ name: c.name, ms: times[times.length >> 1], min: times[0], max: times.at(-1), n: times.length, mismatches, digest: first }));
}
process.exit(0);
