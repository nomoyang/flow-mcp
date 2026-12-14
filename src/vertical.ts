import { execFile } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { FFMPEG_HINT } from "./platform.js";

const run = promisify(execFile);
const FFMPEG = process.env.FLOW_MCP_FFMPEG ?? "ffmpeg";

export interface VerticalOptions {
  video: string;
  mode: "blur" | "crop";
  size: string;
  /** Folder to write into (already resolved by the caller). */
  dir: string;
  output_name?: string;
}

export interface VerticalResult {
  file: string;
  width: number;
  height: number;
  mode: "blur" | "crop";
  seconds: number;
}

// "1080x1921" -> 1080x1920: yuv420p and libx264 need even sides.
export function evenSize(size: string): { width: number; height: number } {
  const m = /^(\d{2,4})x(\d{2,4})$/.exec(size);
  if (!m) throw new Error(`size must look like 1080x1920, got "${size}".`);
  const width = Number(m[1]) - (Number(m[1]) % 2);
  const height = Number(m[2]) - (Number(m[2]) % 2);
  if (width < 16 || height < 16) throw new Error(`size ${size} is too small.`);
  return { width, height };
}

// Filter graph for one input. Only numbers go into the strings: file paths never do (they hold spaces and CJK).
export function verticalGraph(mode: "blur" | "crop", width: number, height: number): string {
  if (mode === "crop") {
    return `[0:v]scale=${width}:${height}:force_original_aspect_ratio=increase:force_divisible_by=2,crop=${width}:${height},setsar=1,format=yuv420p[v]`;
  }
  return [
    `[0:v]split=2[bgsrc][fgsrc]`,
    `[bgsrc]scale=${width}:${height}:force_original_aspect_ratio=increase:force_divisible_by=2,crop=${width}:${height},gblur=sigma=40[bg]`,
    `[fgsrc]scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2[fg]`,
    `[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p[v]`,
  ].join(";");
}

// ffmpeg alone is enough to learn the length and whether there is sound: `-i` with no output prints the streams and
// exits non-zero, which is the expected path here.
export async function probe(file: string): Promise<{ seconds: number; audio: boolean }> {
  let text = "";
  try {
    await run(FFMPEG, ["-hide_banner", "-i", file], { maxBuffer: 8 * 1024 * 1024 });
  } catch (err) {
    const e = err as { code?: string; stderr?: string };
    if (e.code === "ENOENT") throw new Error(`ffmpeg is not installed (${FFMPEG_HINT}).`);
    text = e.stderr ?? "";
  }
  const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  const seconds = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0;
  return { seconds, audio: /Stream #\d+:\d+[^\n]*: Audio:/.test(text) };
}

const cleanName = (s: string) => s.replace(/[^\p{L}\p{N}_.-]+/gu, "_").replace(/\.mp4$/i, "").replace(/^\.+|[. ]+$/g, "");

function freeName(dir: string, stem: string, input: string): string {
  for (let n = 1; ; n++) {
    const file = join(dir, `${stem}${n === 1 ? "" : `-${n}`}.mp4`);
    if (!existsSync(file) && resolve(file) !== resolve(input)) return file;
  }
}

export async function makeVertical(o: VerticalOptions): Promise<VerticalResult> {
  if (!isAbsolute(o.video)) throw new Error(`video must be an absolute path, got "${o.video}".`);
  if (!existsSync(o.video) || !statSync(o.video).isFile()) throw new Error(`Video not found: ${o.video}`);
  const { width, height } = evenSize(o.size);
  const info = await probe(o.video);
  mkdirSync(o.dir, { recursive: true });
  const stem = (o.output_name ? cleanName(o.output_name) : "") || `${cleanName(basename(o.video, extname(o.video))) || "video"}-vertical`;
  // -n: ffmpeg itself refuses to overwrite, so even a file that appears between the check and the write survives.
  for (let attempt = 0; attempt < 5; attempt++) {
    const file = freeName(o.dir, stem, o.video);
    const args = [
      "-hide_banner", "-v", "error", "-n", "-i", o.video,
      "-filter_complex", verticalGraph(o.mode, width, height),
      "-map", "[v]", "-map", "0:a?",
      "-c:v", "libx264", "-crf", "18", "-preset", "medium", "-pix_fmt", "yuv420p",
      ...(info.audio ? ["-c:a", "aac", "-b:a", "192k"] : []),
      "-movflags", "+faststart", file,
    ];
    try {
      await run(FFMPEG, args, { maxBuffer: 32 * 1024 * 1024 });
    } catch (err) {
      const e = err as { code?: string | number; stderr?: string };
      if (e.code === "ENOENT") throw new Error(`ffmpeg is not installed (${FFMPEG_HINT}).`);
      if (/already exists/i.test(e.stderr ?? "")) continue;
      throw new Error(`ffmpeg could not make the vertical video: ${(e.stderr ?? String(err)).slice(-600)}`);
    }
    const out = await probe(file);
    return { file, width, height, mode: o.mode, seconds: Number((out.seconds || info.seconds).toFixed(2)) };
  }
  throw new Error("Could not find a free output name.");
}
