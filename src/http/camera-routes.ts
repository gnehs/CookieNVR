import type { CameraDto, CameraGroupDto, ProbeResult } from "../api-types.ts";
import type { Camera, CameraArrangement, CameraConfig, CameraConnection, CameraGroup, CameraId, CameraStore, GroupId, Route } from "../types.ts";
import { HttpError } from "./errors.ts";
import { parseCameraConfig, parseConnection } from "./parse.ts";
import { json, noContent } from "./respond.ts";
import { asObject, readJson, str } from "./validate.ts";
import { msg } from "../messages/index.ts";

export interface CameraDeps {
  cameras: CameraStore;
  probe: (conn: CameraConnection) => Promise<ProbeResult>;
  /** 組出對用戶端的攝影機資料；SSE 推送用的是同一個，見 createCameraDto */
  cameraDto: CameraDtoBuilder;
  /** 攝影機已移除後呼叫；實際清除在背景進行，失敗由實作寫入日誌。 */
  purgeRecordings: (id: CameraId) => void;
  /** 修改時把用戶端送來的設定與原本的合併；沒給就整份取代 */
  mergeConfig?: (incoming: CameraConfig, existing: CameraConfig) => CameraConfig;
}

export type CameraDtoBuilder = (camera: Camera, req: Request, admin: boolean) => CameraDto;

export interface CameraDtoParts {
  cameraStatus: (id: CameraId) => { online: boolean; recording: boolean };
  rtspUrls: (id: CameraId, req: Request) => { main: string; sub: string | null };
  /** 對外的設定（例如只放生效中的物件類別）；沒給就原樣 */
  publicConfig?: (config: CameraConfig) => CameraConfig;
}

export const createCameraDto =
  ({ cameraStatus, rtspUrls, publicConfig = (c) => c }: CameraDtoParts): CameraDtoBuilder =>
  (camera, req, admin) => ({
    id: camera.id,
    position: camera.position,
    groupId: camera.groupId,
    config: publicConfig(admin ? camera.config : redactConfig(camera.config)),
    ...cameraStatus(camera.id),
    rtsp: rtspUrls(camera.id, req),
  });

const stripUrlCredentials = (url: string) => url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, "$1");

/** 一般使用者看不到相機的帳號、密碼，也看不到嵌在 RTSP 網址裡的帳密。 */
export function redactConfig(config: CameraConfig): CameraConfig {
  const c = config.connection;
  let connection: CameraConnection;
  if (c.type === "tapo") {
    connection = { ...c, username: "", password: "" };
  } else {
    connection = { ...c, mainUrl: stripUrlCredentials(c.mainUrl) };
    if (c.subUrl !== undefined) connection.subUrl = stripUrlCredentials(c.subUrl);
    if (c.onvif) connection.onvif = { ...c.onvif, username: "", password: "" };
  }
  return { ...config, connection };
}

const GROUP_NAME_MAX = 40;

const groupDto = (g: CameraGroup): CameraGroupDto => ({ id: g.id, name: g.name });

const parseGroupName = (value: unknown): string => str(asObject(value), "name", { max: GROUP_NAME_MAX }).trim();

/** 只檢查形狀；id 對不對得上由 store 處理（略過不存在的、補上漏掉的） */
export function parseArrangement(value: unknown): CameraArrangement {
  const body = asObject(value);
  const { groups, cameras } = body;
  if (!Array.isArray(groups) || !groups.every((g) => typeof g === "string")) throw new HttpError(400, msg("field.notStringArray", { path: "groups" }));
  if (!Array.isArray(cameras)) throw new HttpError(400, msg("field.notArray", { path: "cameras" }));
  return {
    groups: groups as GroupId[],
    cameras: cameras.map((c, i) => {
      const o = asObject(c, `cameras[${i}]`);
      if (typeof o.id !== "string") throw new HttpError(400, msg("field.notString", { path: `cameras[${i}].id` }));
      if (o.groupId !== null && typeof o.groupId !== "string") throw new HttpError(400, msg("field.stringOrNull", { path: `cameras[${i}].groupId` }));
      return { id: o.id as CameraId, groupId: o.groupId as GroupId | null };
    }),
  };
}

/**
 * 修改時沒帶 lens 就沿用原本的：更新前就開著的頁面不認得這個欄位，會把整份設定少了它送回來，
 * 望遠鏡頭就變成讀廣角的串流。現在的介面一定會帶，而且既有的攝影機不能換鏡頭。
 */
export function keepLens(incoming: CameraConfig, existing: CameraConfig): CameraConfig {
  const [next, prev] = [incoming.connection, existing.connection];
  if (next.type !== "tapo" || prev.type !== "tapo" || next.lens || !prev.lens) return incoming;
  return { ...incoming, connection: { ...next, lens: prev.lens } };
}

export function cameraRoutes({ cameras, probe, cameraDto: toDto, purgeRecordings, mergeConfig = (c) => c }: CameraDeps): Route[] {
  const find = (raw: string | undefined): Camera => {
    const camera = cameras.get((raw ?? "") as CameraId);
    if (!camera) throw new HttpError(404, msg("http.cameraNotFound"));
    return camera;
  };

  const findGroup = (raw: string | undefined): CameraGroup => {
    const group = cameras.groups().find((g) => g.id === raw);
    if (!group) throw new HttpError(404, msg("http.groupNotFound"));
    return group;
  };

  return [
    {
      method: "GET",
      path: "/api/camera-groups",
      access: "user",
      handler() {
        return json(cameras.groups().map(groupDto));
      },
    },
    {
      method: "POST",
      path: "/api/camera-groups",
      access: "admin",
      async handler(ctx) {
        return json(groupDto(cameras.createGroup(parseGroupName(await readJson(ctx.req)))), 201);
      },
    },
    {
      method: "PUT",
      path: "/api/camera-groups/:id",
      access: "admin",
      async handler(ctx) {
        const group = findGroup(ctx.params.id);
        return json(groupDto(cameras.renameGroup(group.id, parseGroupName(await readJson(ctx.req)))));
      },
    },
    {
      method: "DELETE",
      path: "/api/camera-groups/:id",
      access: "admin",
      handler(ctx) {
        cameras.removeGroup(findGroup(ctx.params.id).id);
        return noContent();
      },
    },
    {
      method: "PUT",
      path: "/api/camera-layout",
      access: "admin",
      async handler(ctx) {
        cameras.arrange(parseArrangement(await readJson(ctx.req)));
        return json({ groups: cameras.groups().map(groupDto), cameras: cameras.list().map((c) => toDto(c, ctx.req, true)) });
      },
    },
    {
      method: "GET",
      path: "/api/cameras",
      access: "user",
      handler(ctx) {
        const admin = ctx.principal?.role === "admin";
        return json(cameras.list().map((c) => toDto(c, ctx.req, admin)));
      },
    },
    {
      method: "POST",
      path: "/api/cameras",
      access: "admin",
      async handler(ctx) {
        const camera = cameras.create(parseCameraConfig(await readJson(ctx.req)));
        return json(toDto(camera, ctx.req, true), 201);
      },
    },
    {
      method: "POST",
      path: "/api/cameras/test",
      access: "admin",
      async handler(ctx) {
        return json(await probe(parseConnection(await readJson(ctx.req))));
      },
    },
    {
      method: "PUT",
      path: "/api/cameras/:id",
      access: "admin",
      async handler(ctx) {
        const existing = find(ctx.params.id);
        const config = mergeConfig(keepLens(parseCameraConfig(await readJson(ctx.req)), existing.config), existing.config);
        return json(toDto(cameras.update(existing.id, config), ctx.req, true));
      },
    },
    {
      method: "DELETE",
      path: "/api/cameras/:id",
      access: "admin",
      handler(ctx) {
        const recordings = ctx.url.searchParams.get("recordings");
        if (recordings !== null && recordings !== "delete") throw new HttpError(400, msg("field.onlyValue", { path: "recordings", value: "delete" }));
        const { id } = find(ctx.params.id);
        cameras.remove(id);
        if (recordings === "delete") purgeRecordings(id);
        return noContent();
      },
    },
  ];
}
