// 模擬 Tapo：獨立的 MediaMTX 加上兩個 ffmpeg 推 testsrc，路徑 /stream1（高解析度）與 /stream2（低解析度）。
// --dual 模擬雙鏡頭機型：另外推望遠鏡頭的 /stream6 與 /stream7。
// 用法：bun scripts/fake-camera.ts --port 28555 [--user NAME --pass SECRET] [--ffmpeg ffmpeg] [--mediamtx mediamtx]
// mediamtx 內建帳密只接受 A-Z 0-9 與 !$()*+.;<=>[]^_-,@#& 這些字元（: / ? 不行）。
// 全部串流都上線後，stdout 會印出一行 "READY rtsp://127.0.0.1:<port>"。
// --scene 改用可控的畫面測動作偵測：靜止的彩條加少量雜訊，依時間表（推流開始後的秒數）出現移動物體或亮度突變。
//   例：--scene "box=20-35;light=60-80;box=100-"。box 是畫面左半中段來回移動的黑色方塊（約占畫面 10%×17%，
//   x 介於 10% 到 60%、y 介於 40% 到 57%）；light 是整體變亮。結尾省略代表一直持續。
//   測物件辨識用：street（不帶時間）把背景換成有一台停著的汽車的街景（汽車約在 x 45%–54%、y 43%–49%）；
//   person=20-35 是一個行人在畫面左側來回走（x 介於 5% 到 42%、y 50% 到 78%）。兩張圖都是 CC0，見 detector/assets/README.md。
//   測狀態辨識用：door=20-40 是畫面右側一塊靜止的白色「門板」（x 65%–95%、y 15%–85%），可以重複寫多段，例如 "door=0-30;door=60-90"。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "28555" },
    user: { type: "string" },
    pass: { type: "string" },
    ffmpeg: { type: "string", default: "ffmpeg" },
    mediamtx: { type: "string", default: "mediamtx" },
    scene: { type: "string" },
    dual: { type: "boolean", default: false },
  },
});

const ASSETS = resolve(import.meta.dir, "../detector/assets");
/** 單張圖片變成無限長、帶時間戳的影像來源 */
const still = (file: string, rate: number) => `movie=${join(ASSETS, file)},loop=loop=-1:size=1:start=0,setpts=N/${rate}/TB`;

/** "box=20-35;light=60-" → lavfi 濾鏡圖；時間是推流開始後的秒數。drawbox 的位置不吃 t，移動的方塊用 overlay 疊 */
function sceneFilter(spec: string, size: string, rate: number): string {
  const [w, h] = size.split("x").map(Number) as [number, number];
  const enable = (range: string) => {
    const [from, to] = range.split("-");
    return to ? `between(t\\,${Number(from)}\\,${Number(to)})` : `gte(t\\,${Number(from)})`;
  };
  const items = spec.split(";").filter(Boolean);
  const background = items.includes("street") ? `${still("street.jpg", rate)},scale=${size}` : `smptehdbars=size=${size}:rate=${rate}`;
  const chains = [`${background},format=yuv420p,noise=alls=3:allf=t[v0]`];
  let n = 0;
  for (const item of items.filter((i) => i !== "street")) {
    const [kind, range = "0-"] = item.split("=");
    const from = `[v${n}]`;
    const to = `[v${++n}]`;
    if (kind === "box") {
      chains.push(`color=c=black:size=${Math.round(w / 10)}x${Math.round(h / 6)}:rate=${rate}[b${n}]`);
      chains.push(`${from}[b${n}]overlay=x='W*(0.1+0.4*abs(mod(t/6\\,2)-1))':y=H*0.4:shortest=0:enable='${enable(range)}'${to}`);
    } else if (kind === "person") {
      // 素材是在 1280 寬的街景上約 150 寬的行人
      chains.push(`${still("person.jpg", rate)},scale=${Math.round((w * 150) / 1280)}:-2[p${n}]`);
      chains.push(`${from}[p${n}]overlay=x='W*(0.05+0.25*abs(mod(t/6\\,2)-1))':y=H*0.5:shortest=0:enable='${enable(range)}'${to}`);
    } else if (kind === "door") {
      chains.push(`${from}drawbox=x=iw*0.65:y=ih*0.15:w=iw*0.3:h=ih*0.7:color=white:t=fill:enable='${enable(range)}'${to}`);
    } else if (kind === "light") chains.push(`${from}eq=brightness=0.3:enable='${enable(range)}'${to}`);
    else throw new Error(`不認得的場景項目：${item}`);
  }
  chains.push(`[v${n}]null`);
  return chains.join(";");
}

const STREAMS = [
  { name: "stream1", video: "1920x1080", rate: 15, bitrate: "2M" },
  { name: "stream2", video: "640x360", rate: 10, bitrate: "300k" },
  ...(values.dual
    ? [
        { name: "stream6", video: "1280x720", rate: 15, bitrate: "2M" },
        { name: "stream7", video: "320x180", rate: 10, bitrate: "300k" },
      ]
    : []),
];
const port = Number(values.port);
const { user, pass } = values;
if ((user === undefined) !== (pass === undefined)) {
  console.error("--user 與 --pass 要一起給");
  process.exit(2);
}

const dir = mkdtempSync(join(tmpdir(), "fake-camera-"));
const confPath = join(dir, "mediamtx.yml");

const readUser =
  user === undefined
    ? `  - user: any\n    pass:\n    permissions:\n      - action: read\n`
    : `  - user: ${JSON.stringify(user)}\n    pass: ${JSON.stringify(pass)}\n    permissions:\n      - action: read\n`;

// ffmpeg 從本機免帳密推流；對外讀取才需要帳密
writeFileSync(
  confPath,
  `logLevel: info
api: false
metrics: false
pprof: false
playback: false
rtmp: false
hls: false
webrtc: false
srt: false
moq: false
rtspTransports: [tcp]
rtspAddress: :${port}
authInternalUsers:
  - user: any
    pass:
    ips: ["127.0.0.1", "::1"]
    permissions:
      - action: publish
${readUser}paths:
${STREAMS.map((s) => `  ${s.name}:\n`).join("")}`,
);

const children = new Set<Bun.Subprocess>();
let stopping = false;
const online = new Set<string>();

function stop(code: number): never {
  stopping = true;
  for (const c of children) c.kill("SIGTERM");
  rmSync(dir, { recursive: true, force: true });
  process.exit(code);
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

const mtx = Bun.spawn([values.mediamtx!, confPath], { stdout: "pipe", stderr: "inherit" });
children.add(mtx);
void mtx.exited.then((code) => {
  if (!stopping) {
    console.error(`mediamtx 非預期結束（${code}）`);
    stop(1);
  }
});

void (async () => {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of mtx.stdout) {
    buf += decoder.decode(chunk, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const m = /\[path (stream\d)\] stream is available/.exec(line);
      if (m?.[1] && !online.has(m[1])) {
        online.add(m[1]);
        if (online.size === STREAMS.length) console.log(`READY rtsp://127.0.0.1:${port}`);
      }
    }
  }
})();

function publish(name: string, video: string, rate: number, bitrate: string) {
  const args = [
    values.ffmpeg!, "-hide_banner", "-loglevel", "error", "-re",
    "-f", "lavfi", "-i", values.scene ? sceneFilter(values.scene, video, rate) : `testsrc2=size=${video}:rate=${rate}`,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=8000",
    "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
    "-pix_fmt", "yuv420p", "-g", String(rate * 2), "-b:v", bitrate,
    "-c:a", "pcm_alaw", "-ar", "8000", "-ac", "1",
    "-f", "rtsp", "-rtsp_transport", "tcp", `rtsp://127.0.0.1:${port}/${name}`,
  ];
  const run = async () => {
    while (!stopping) {
      const p = Bun.spawn(args, { stdout: "ignore", stderr: "ignore" });
      // 場景的時間從推流程序啟動算起；測試用這行換算成牆上時間
      if (values.scene) console.log(`PUBLISH ${name} ${Date.now()}`);
      children.add(p);
      await p.exited;
      children.delete(p);
      if (!stopping) await Bun.sleep(500);
    }
  };
  void run();
}

for (const s of STREAMS) publish(s.name, s.video, s.rate, s.bitrate);
