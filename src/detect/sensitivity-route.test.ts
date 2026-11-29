import { expect, test } from "bun:test";
import type { SensitivitySuggestionDto } from "../api-types.ts";
import { openDb } from "../db.ts";
import { toErrorResponse } from "../http/respond.ts";
import { createCameraStore } from "../stores/index.ts";
import type { CameraConfig, CameraId, DetectConfig } from "../types.ts";
import { PREVIEW_THRESHOLDS } from "./config.ts";
import { insertSample, maskKeyOf } from "./sample-store.ts";
import { sensitivityRoutes } from "./sensitivity-route.ts";

const NOW = 50 * 24 * 3600_000;
const square = { points: [[0.1, 0.1], [0.4, 0.1], [0.4, 0.4]] as [number, number][] };

function setup(detect: Partial<DetectConfig> = {}) {
  const db = openDb(":memory:");
  const cameras = createCameraStore(db);
  const config = { name: "a", enabled: true, connection: { type: "rtsp", mainUrl: "rtsp://cam/main", transport: "tcp" }, record: { enabled: true, audio: false, direct: false }, detect } as CameraConfig;
  const camera = cameras.create(config);
  const [route] = sensitivityRoutes({ db, cameras, now: () => NOW });
  const call = async (id: string) => {
    const url = new URL(`http://nvr/api/cameras/${id}/sensitivity-suggestion`);
    try {
      return await route!.handler({ req: new Request(url), url, params: { id }, principal: null, ip: "127.0.0.1" });
    } catch (err) {
      return toErrorResponse(err);
    }
  };
  const add = (object: boolean, strength: number, maskKey: string) =>
    insertSample(db, { cameraId: camera.id, eventId: null, atMs: NOW - 1000, object, sustained: PREVIEW_THRESHOLDS.map(() => strength), maskKey }, NOW);
  return { route: route!, call, camera, add };
}

test("admin only", () => {
  expect(setup().route).toMatchObject({ method: "GET", path: "/api/cameras/:id/sensitivity-suggestion", access: "admin" });
});

test("an unknown camera is a 404", async () => {
  expect((await setup().call("nope")).status).toBe(404);
});

test("evaluates against the saved setting and only the samples under the current masks", async () => {
  const { call, camera, add } = setup({ masks: [square], threshold: 25, minArea: 0.005 });
  const key = maskKeyOf([square]);
  for (let i = 0; i < 12; i++) {
    add(true, 0.1, key);
    add(false, 0.007, key);
    // 排除區域改過之前的樣本不算
    add(false, 0.5, "old");
  }
  const res = await call(camera.id);
  expect(res.status).toBe(200);
  expect((await res.json()) as SensitivitySuggestionDto).toEqual({ state: "suggest", objects: 12, empty: 12, skipped: 12, threshold: 25, minArea: 0.0075, eventIds: [] });
});

test("a camera without samples is still collecting", async () => {
  const { call, camera } = setup();
  expect(await (await call(camera.id as CameraId)).json()).toEqual({ state: "collecting", objects: 0, empty: 0, need: 10 });
});
