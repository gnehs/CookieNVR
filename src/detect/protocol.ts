import type { DetectFrameState } from "../api-types.ts";
import type { Msg } from "../messages/index.ts";
import type { MaskPolygon } from "../types.ts";

/**
 * 主程序寫給 detect worker 的控制檔（JSON）。worker 每張畫面重讀一次，所以改設定、
 * 鏡頭移動都不用重啟 worker。supervisor 不給 worker stdin，控制檔是唯一的下行通道。
 */
export interface DetectControl {
  /** false：只解碼供快照，不做差分 */
  diff: boolean;
  threshold: number;
  minArea: number;
  masks: MaskPolygon[];
  /** 鏡頭移動中；從 true 變回 false 時重設背景 */
  paused: boolean;
  /** 有人在設定頁看「畫面變化」：每張畫面多算各靈敏度下的分數 */
  preview: boolean;
}

export const IDLE_CONTROL: DetectControl = { diff: false, threshold: 25, minArea: 0.005, masks: [], paused: false, preview: false };

export function parseControl(text: string): DetectControl | null {
  try {
    const v = JSON.parse(text) as Partial<DetectControl>;
    if (typeof v !== "object" || v === null) return null;
    return {
      diff: v.diff === true,
      threshold: typeof v.threshold === "number" ? v.threshold : IDLE_CONTROL.threshold,
      minArea: typeof v.minArea === "number" ? v.minArea : IDLE_CONTROL.minArea,
      masks: Array.isArray(v.masks) ? v.masks : [],
      paused: v.paused === true,
      preview: v.preview === true,
    };
  } catch {
    return null;
  }
}

/** worker stdout 的訊息種類，訊框見 workers/framing.ts */
export const enum MsgKind {
  /** JSON 的 FrameResult */
  frame = 1,
  /** 一張 JPEG */
  jpeg = 2,
  /** JSON 的 DecodeReport，硬體解碼開始運作或退回 CPU 時各送一次 */
  decode = 3,
}

/** hw：第一張畫面已經由顯示卡解出；cpu：顯示卡啟動失敗，這次執行改用 CPU（reason 是白話，detail 是 ffmpeg 的訊息） */
export type DecodeReport = { mode: "hw"; deviceId: string } | { mode: "cpu"; reason: string; reasonMsg?: Msg; detail: string };

export interface FrameResult {
  at: number;
  state: DetectFrameState;
  score: number | null;
  motion: boolean;
  /** state 是 ok、而且控制檔要求預覽或這張算動作時：`PREVIEW_THRESHOLDS` 各門檻下的分數 */
  curve?: number[];
}

export type WorkerMsg = { kind: "frame"; result: FrameResult } | { kind: "jpeg"; at: number; bytes: Uint8Array };

const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);

/** 從 image2pipe 的 MJPEG 流切出完整的 JPEG（SOI 到 EOI；ffmpeg 不嵌縮圖，EOI 不會出現在中間） */
export class JpegSplitter {
  private buf = new Uint8Array(0);
  /** buf 開頭已經找過、確定沒有 EOI 的長度，下一塊來時不必重找 */
  private searched = 0;

  push(chunk: Uint8Array): Uint8Array[] {
    const merged = Buffer.allocUnsafeSlow(this.buf.length + chunk.length);
    merged.set(this.buf);
    merged.set(chunk, this.buf.length);
    const out: Uint8Array[] = [];
    let at = 0;
    let searched = this.searched;
    for (;;) {
      const start = merged.indexOf(SOI, at);
      if (start < 0) {
        // 結尾的 0xff 可能是下一個 SOI 的前半
        at = merged.length - (merged.at(-1) === 0xff && merged.length > at ? 1 : 0);
        searched = 0;
        break;
      }
      const end = merged.indexOf(EOI, Math.max(start + 2, searched));
      at = start;
      if (end < 0) {
        searched = Math.max(2, merged.length - start - 1);
        break;
      }
      out.push(new Uint8Array(merged.subarray(start, end + 2)));
      at = end + 2;
      searched = 0;
    }
    this.buf = new Uint8Array(merged.subarray(at));
    this.searched = searched;
    return out;
  }
}

export async function* chunksOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}
