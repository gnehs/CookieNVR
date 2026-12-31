import { describe, expect, test } from "bun:test";
import { explainFailure } from "../src/camera/probe.ts";
import { msg } from "../src/messages/index.ts";
import { explainProbe, maskedField, maskUrlPassword } from "./camera-form-logic.ts";

describe("explainProbe", () => {
  test("a missing telephoto stream points at the lens choice", () => {
    const help = explainProbe({ errorMsg: msg("probe.notFound"), stream: "main" }, { type: "tapo", lens: "tele" });
    expect(help.message).toContain("telephoto");
  });

  const cases: [stderr: string, timedOut: boolean, tapo: "host" | "credentials" | "url", rtsp: "host" | "credentials" | "url"][] = [
    ["401 Unauthorized", false, "credentials", "credentials"],
    ["403 Forbidden", false, "credentials", "credentials"],
    ["404 Not Found", false, "host", "url"],
    ["453 Not Enough Bandwidth", false, "host", "host"],
    ["[rtsp @ 0x1] Failed reading RTSP data: Operation timed out", false, "host", "host"],
    ["Connection refused", false, "host", "url"],
    ["No route to host", false, "host", "url"],
    ["Failed to resolve hostname cam.local", false, "host", "url"],
    ["", true, "host", "url"],
    ["[rtsp @ 0x1] method DESCRIBE failed: Weird Thing", false, "host", "url"],
  ];

  for (const [stderr, timedOut, tapoField, rtspField] of cases) {
    test(`後端 ${explainFailure(stderr, timedOut, false).code} 掛在對的欄位，而且沒有英文原文`, () => {
      for (const type of ["tapo", "rtsp"] as const) {
        const help = explainProbe({ errorMsg: explainFailure(stderr, timedOut, type === "tapo"), stream: "main" }, { type });
        expect(help.field).toBe(type === "tapo" ? tapoField : rtspField);
        expect(help.message).not.toMatch(/ffmpeg|Operation timed out|Weird Thing|Failed to resolve|0x1/);
        expect(help.message).not.toContain("主碼流");
      }
    });
  }

  test("低畫質串流的失敗一律掛在低畫質網址欄", () => {
    const help = explainProbe({ errorMsg: explainFailure("404 Not Found", false, false), stream: "sub" }, { type: "rtsp" });
    expect(help).toEqual({ field: "subUrl", message: "Low-quality stream: Stream not found. Check that the path at the end of the URL (for example /stream1) is correct." });
  });

  test("連線名額滿時點出其他軟體佔用與改接 CookieNVR 的做法", () => {
    for (const stderr of ["method OPTIONS failed: 453 (Not Enough Bandwidth)", "Failed reading RTSP data: Operation timed out"]) {
      const help = explainProbe({ errorMsg: explainFailure(stderr, false, true), stream: "main" }, { type: "tapo" });
      expect(help.message).toContain("Frigate");
      expect(help.message).toContain("CookieNVR's stream URL");
    }
  });

  test("主機缺少 ffprobe 時沒有對應欄位", () => {
    expect(explainProbe({ errorMsg: msg("probe.noFfprobe", { bin: "ffprobe" }), stream: "main" }, { type: "tapo" }).field).toBeNull();
  });
});

describe("maskUrlPassword", () => {
  test("遮住帳號後面的密碼", () => {
    expect(maskUrlPassword("rtsp://admin:s3cr:et@192.168.1.60:554/stream1")).toBe("rtsp://admin:••••@192.168.1.60:554/stream1");
  });

  test("沒有密碼或沒有帳密時原樣", () => {
    expect(maskUrlPassword("rtsp://192.168.1.60:554/stream1")).toBe("rtsp://192.168.1.60:554/stream1");
    expect(maskUrlPassword("rtsp://admin@192.168.1.60/s")).toBe("rtsp://admin@192.168.1.60/s");
    expect(maskUrlPassword("")).toBe("");
  });
});

describe("maskedField", () => {
  test("未聚焦時畫面遮住密碼，送出的值仍是完整網址", () => {
    const f = maskedField("rtsp://u:pw@h/s1");
    expect(f.display()).toBe("rtsp://u:••••@h/s1");
    expect(f.value()).toBe("rtsp://u:pw@h/s1");
  });

  test("聚焦後顯示完整內容，編輯後失焦再遮住", () => {
    const f = maskedField("rtsp://u:pw@h/s1");
    f.focus();
    expect(f.display()).toBe("rtsp://u:pw@h/s1");
    f.input("rtsp://u:newpw@h/s2");
    f.blur();
    expect(f.display()).toBe("rtsp://u:••••@h/s2");
    expect(f.value()).toBe("rtsp://u:newpw@h/s2");
  });

  test("未聚焦時畫面上的遮蔽值不會覆蓋真正的網址", () => {
    const f = maskedField("rtsp://u:pw@h/s1");
    f.input(f.display());
    expect(f.value()).toBe("rtsp://u:pw@h/s1");
  });

  test("沒聚焦就填入的完整網址照收（例如自動填入）", () => {
    const f = maskedField("");
    f.input("rtsp://u:pw@h/s1");
    expect(f.value()).toBe("rtsp://u:pw@h/s1");
    expect(f.display()).toBe("rtsp://u:••••@h/s1");
  });
});
