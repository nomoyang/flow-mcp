import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = mkdtempSync(join(tmpdir(), "flowmcp-vert-"));
process.env.FLOW_MCP_HOME = join(base, "home");
process.env.FLOW_MCP_OUTPUT = join(base, "out");
process.env.FLOW_MCP_PORT = "47312";
const { verticalHere } = await import("../dist/core.js");

// A folder with a space and a CJK character, like the real ones.
const work = join(base, "my 影片 dir");
mkdirSync(work, { recursive: true });
after(() => {
  try { rmSync(base, { recursive: true, force: true }); } catch {}
});

const ff = (...a) => execFileSync("ffmpeg", ["-v", "error", "-y", ...a]);
const probe = (file) => {
  const j = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file], { encoding: "utf8" }));
  const v = j.streams.find((s) => s.codec_type === "video");
  return { w: v.width, h: v.height, sar: v.sample_aspect_ratio, audio: j.streams.some((s) => s.codec_type === "audio"), dur: Number(j.format.duration) };
};

const withAudio = join(work, "有聲 clip.mp4");
const silent = join(work, "silent clip.mp4");
ff("-f", "lavfi", "-i", "testsrc=size=1280x720:rate=25:duration=2", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", withAudio);
ff("-f", "lavfi", "-i", "testsrc=size=1280x720:rate=25:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", silent);

for (const mode of ["blur", "crop"]) {
  for (const [label, input, hasAudio] of [["with audio", withAudio, true], ["silent", silent, false]]) {
    test(`${mode} mode, ${label}`, async () => {
      const before = readFileSync(input);
      const r = await verticalHere({ video: input, mode, size: "1080x1920" });
      assert.equal(r.mode, mode);
      assert.equal(r.width, 1080);
      assert.equal(r.height, 1920);
      assert.notEqual(r.file, input);
      assert.ok(statSync(r.file).size > 0);
      const p = probe(r.file);
      assert.equal(p.w, 1080);
      assert.equal(p.h, 1920);
      assert.equal(p.sar, "1:1");
      assert.equal(p.audio, hasAudio);
      const inP = probe(input);
      assert.ok(Math.abs(p.dur - inP.dur) <= 0.2, `duration ${p.dur} vs ${inP.dur}`);
      assert.ok(Math.abs(r.seconds - p.dur) <= 0.2);
      assert.deepEqual(readFileSync(input), before, "input must be untouched");
    });
  }
}

// Pixel checks. Source: left half pure red, right half pure blue (1280x720). 540x960 output:
//  crop: the scaled picture (1707x960) is cut to its middle 540 columns, so EVERY row, top and bottom included, is
//        sharp red | sharp blue with the step at x=270 (no blur, no black).
//  blur: the picture sits as a 540x304 strip in the middle (rows ~328-632); the rest is the same crop blurred with
//        sigma 40, so the top/bottom rows are red -> purple -> blue with NO sharp step, and never black.
// A swapped implementation fails: crop with blur fill has a smooth top row (sharp-step assertion fails); blur with a
// plain crop has a sharp top row (smoothness assertion fails); black bars fail the "not black" assertions.
const split = join(work, "split.mp4");
ff("-f", "lavfi", "-i", "color=c=red:s=640x720:r=25:d=2", "-f", "lavfi", "-i", "color=c=blue:s=640x720:r=25:d=2", "-filter_complex", "hstack", "-c:v", "libx264", "-pix_fmt", "yuv420p", split);
const W = 540;
const H = 960;
const frameOf = (file) => {
  const buf = execFileSync("ffmpeg", ["-v", "error", "-ss", "0.5", "-i", file, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { maxBuffer: 64 * 1024 * 1024 });
  assert.equal(buf.length, W * H * 3, "one full rgb24 frame");
  return (x, y) => [buf[(y * W + x) * 3], buf[(y * W + x) * 3 + 1], buf[(y * W + x) * 3 + 2]];
};
const isRed = ([r, g, b]) => r > 200 && g < 60 && b < 60;
const isBlue = ([r, g, b]) => b > 200 && r < 60 && g < 60;
const notBlack = ([r, g, b]) => r + g + b > 150;
// Largest red-channel change between two pixels 4 apart along a row: a hard edge is ~250, a sigma-40 blur under ~15.
const maxStep = (px, y) => {
  let m = 0;
  for (let x = 0; x + 4 < W; x++) m = Math.max(m, Math.abs(px(x + 4, y)[0] - px(x, y)[0]));
  return m;
};

test("pixels, crop mode: top and bottom rows are sharp source picture, not blur fill or black", async () => {
  const r = await verticalHere({ video: split, mode: "crop", size: "540x960", output_name: "px-crop" });
  const px = frameOf(r.file);
  for (const y of [2, 6, 480, 953, 957]) {
    assert.ok(isRed(px(100, y)), `red at (100,${y}): ${px(100, y)}`);
    assert.ok(isBlue(px(440, y)), `blue at (440,${y}): ${px(440, y)}`);
    assert.ok(maxStep(px, y) > 150, `row ${y} has the hard red/blue step of the sharp source (${maxStep(px, y)})`);
  }
});

test("pixels, blur mode: no letterbox bars, centre is the picture, top/bottom are a smooth blur", async () => {
  const r = await verticalHere({ video: split, mode: "blur", size: "540x960", output_name: "px-blur" });
  const px = frameOf(r.file);
  for (const y of [2, 6, 953, 957]) {
    for (const x of [20, 270, 520]) assert.ok(notBlack(px(x, y)), `not black at (${x},${y}): ${px(x, y)}`);
    assert.ok(maxStep(px, y) < 60, `row ${y} is smooth (${maxStep(px, y)})`);
    // red on the left, blue on the right, a mix in the middle
    assert.ok(px(20, y)[0] > px(20, y)[2] + 80 && px(520, y)[2] > px(520, y)[0] + 80, `left reddish, right bluish at row ${y}`);
    const mid = px(270, y);
    assert.ok(mid[0] > 60 && mid[2] > 60, `the blur mixes both colours at the seam: ${mid}`);
  }
  // the centre strip is the unblurred source: pure colours and a hard edge
  for (const y of [400, 480, 560]) {
    assert.ok(isRed(px(100, y)), `red centre at (100,${y}): ${px(100, y)}`);
    assert.ok(isBlue(px(440, y)), `blue centre at (440,${y}): ${px(440, y)}`);
    assert.ok(maxStep(px, y) > 150, `centre row ${y} is sharp (${maxStep(px, y)})`);
  }
  // the strip does not reach the top or bottom: row 100 and row 860 stay in the blur
  assert.ok(maxStep(px, 100) < 60 && maxStep(px, 860) < 60);
});

test("running twice gives two different files, never overwriting", async () => {
  const a = await verticalHere({ video: silent, mode: "crop", size: "1080x1920", output_name: "same" });
  const sizeA = statSync(a.file).size;
  const b = await verticalHere({ video: silent, mode: "crop", size: "1080x1920", output_name: "same" });
  assert.notEqual(a.file, b.file);
  assert.equal(statSync(a.file).size, sizeA);
});

test("odd sizes are rounded to even; missing and relative inputs are refused", async () => {
  const r = await verticalHere({ video: silent, mode: "blur", size: "541x961" });
  assert.deepEqual([r.width, r.height], [540, 960]);
  await assert.rejects(() => verticalHere({ video: join(work, "nope.mp4"), mode: "blur", size: "1080x1920" }), /not found/i);
  await assert.rejects(() => verticalHere({ video: "rel.mp4", mode: "blur", size: "1080x1920" }), /absolute/i);
});

test("project puts the output under the project folder", async () => {
  const r = await verticalHere({ video: silent, mode: "crop", size: "540x960", project: "物理動畫" });
  assert.ok(r.file.startsWith(join(process.env.FLOW_MCP_OUTPUT, "物理動畫")));
});
