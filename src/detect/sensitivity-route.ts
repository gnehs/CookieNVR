import type { Database } from "bun:sqlite";
import { HttpError } from "../http/errors.ts";
import { msg } from "../messages/index.ts";
import type { CameraId, CameraStore, Route } from "../types.ts";
import { detectConfigOf } from "./config.ts";
import { maskKeyOf, recentSamples } from "./sample-store.ts";
import { suggestSensitivity } from "./sensitivity-suggestion.ts";

/** 依已儲存的設定評估，表單上還沒儲存的值不算 */
export function sensitivityRoutes(deps: { db: Database; cameras: Pick<CameraStore, "get">; now?: () => number }): Route[] {
  const now = deps.now ?? Date.now;
  return [
    {
      method: "GET",
      path: "/api/cameras/:id/sensitivity-suggestion",
      access: "admin",
      handler({ params }) {
        const camera = deps.cameras.get((params.id ?? "") as CameraId);
        if (!camera) throw new HttpError(404, msg("http.cameraNotFound"));
        const detect = detectConfigOf(camera.config);
        const samples = recentSamples(deps.db, camera.id, maskKeyOf(detect.masks), now());
        return Response.json(suggestSensitivity(samples, { threshold: detect.threshold, minArea: detect.minArea }));
      },
    },
  ];
}
