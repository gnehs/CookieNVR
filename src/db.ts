import { Database } from "bun:sqlite";

const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user', 'admin')),
    created_at INTEGER NOT NULL,
    last_login_at INTEGER
  );
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    user_agent TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE api_tokens (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE cameras (
    id TEXT PRIMARY KEY,
    position INTEGER NOT NULL,
    config TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE segments (
    id INTEGER PRIMARY KEY,
    camera_id TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    start_ms INTEGER NOT NULL,
    end_ms INTEGER,
    size INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX segments_camera_start ON segments (camera_id, start_ms);
  CREATE TABLE events (
    id INTEGER PRIMARY KEY,
    camera_id TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('pixel', 'onvif')),
    start_ms INTEGER NOT NULL,
    end_ms INTEGER,
    score REAL NOT NULL DEFAULT 0,
    labels TEXT NOT NULL DEFAULT '[]',
    has_thumb INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX events_camera_start ON events (camera_id, start_ms);
  `,
  // 兩個來源合併成一筆事件時記為 both；SQLite 改不了 CHECK，只能重建資料表。
  // AUTOINCREMENT：刪掉的事件 id 不再重用，否則瀏覽器會拿快取的舊縮圖給新事件
  `
  CREATE TABLE events_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    camera_id TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('pixel', 'onvif', 'both')),
    start_ms INTEGER NOT NULL,
    end_ms INTEGER,
    score REAL NOT NULL DEFAULT 0,
    labels TEXT NOT NULL DEFAULT '[]',
    has_thumb INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO events_v2 SELECT id, camera_id, source, start_ms, end_ms, score, labels, has_thumb FROM events;
  DROP TABLE events;
  ALTER TABLE events_v2 RENAME TO events;
  CREATE INDEX events_camera_start ON events (camera_id, start_ms);
  CREATE INDEX events_start ON events (start_ms);
  `,
  // 狀態辨識：感應器、訓練用的圖片（檔案在 <dataDir>/states/<感應器>/images）、狀態切換紀錄
  `
  CREATE TABLE state_sensors (
    id TEXT PRIMARY KEY,
    camera_id TEXT NOT NULL,
    config TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE state_images (
    id TEXT PRIMARY KEY,
    sensor_id TEXT NOT NULL REFERENCES state_sensors(id) ON DELETE CASCADE,
    file TEXT NOT NULL,
    label TEXT,
    source TEXT NOT NULL CHECK (source IN ('recording', 'live', 'import')),
    created_at INTEGER NOT NULL,
    guess_label TEXT,
    guess_score REAL
  );
  CREATE INDEX state_images_sensor ON state_images (sensor_id, created_at);
  CREATE TABLE state_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sensor_id TEXT NOT NULL,
    camera_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    from_state TEXT,
    to_state TEXT NOT NULL,
    score REAL NOT NULL,
    has_thumb INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX state_changes_sensor_at ON state_changes (sensor_id, at);
  CREATE INDEX state_changes_at ON state_changes (at);
  `,
  `
  CREATE TABLE camera_groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    position INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  ALTER TABLE cameras ADD COLUMN group_id TEXT REFERENCES camera_groups (id) ON DELETE SET NULL;
  `,
  // 物件框：縮圖那張畫面的框（JSON），以及事件期間每張辨識結果的框（匯出加框影片用）
  `
  ALTER TABLE events ADD COLUMN thumb_boxes TEXT;
  CREATE TABLE event_boxes (
    event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    at_ms INTEGER NOT NULL,
    boxes TEXT NOT NULL
  );
  CREATE INDEX event_boxes_event_at ON event_boxes (event_id, at_ms);
  `,
  // 靈敏度建議：每段動作有沒有辨識到物件，以及它在各像素門檻下的持續強度（curve，JSON）。
  // mask_key 是記錄當下排除區域的指紋；event_id 不設外鍵，事件被刪後樣本照樣有用
  `
  CREATE TABLE detect_samples (
    id INTEGER PRIMARY KEY,
    camera_id TEXT NOT NULL,
    event_id INTEGER,
    at_ms INTEGER NOT NULL,
    object INTEGER NOT NULL,
    curve TEXT NOT NULL,
    mask_key TEXT NOT NULL
  );
  CREATE INDEX detect_samples_camera_at ON detect_samples (camera_id, at_ms);
  `,
  // 錄影一年到頭每分鐘每台多一列，查詢不能跟著歷史長度變慢：
  // - *_duration：最長一筆的長度。起訖有交集的查詢靠它推出開始時間的下限，不必從最早的一筆掃起
  // - segments_camera_start 帶上 end_ms、size：有錄影的日子與用量只讀索引
  // - *_end：進行中（end_ms IS NULL）的與過期的；segments_start：空間不足時由舊到新刪
  `
  DROP INDEX segments_camera_start;
  CREATE INDEX segments_camera_start ON segments (camera_id, start_ms, end_ms, size);
  CREATE INDEX segments_camera_duration ON segments (camera_id, end_ms - start_ms);
  CREATE INDEX segments_end ON segments (end_ms, camera_id, start_ms);
  CREATE INDEX segments_start ON segments (start_ms);
  CREATE INDEX events_duration ON events (end_ms - start_ms);
  CREATE INDEX events_end ON events (end_ms);
  `,
];

/** 開啟資料庫並升級到最新 schema。測試可傳 ":memory:"。 */
export function openDb(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA busy_timeout = 5000");

  const row = db.query("PRAGMA user_version").get() as { user_version: number };
  for (let version = row.user_version; version < MIGRATIONS.length; version++) {
    const migration = MIGRATIONS[version];
    if (migration === undefined) break;
    db.transaction(() => {
      db.run(migration);
      db.run(`PRAGMA user_version = ${version + 1}`);
    })();
  }
  return db;
}
