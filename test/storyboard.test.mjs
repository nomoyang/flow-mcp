import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const base = mkdtempSync(join(tmpdir(), "flowmcp-sb-"));
process.env.FLOW_MCP_HOME = join(base, "home");
process.env.FLOW_MCP_OUTPUT = join(base, "out");
process.env.FLOW_MCP_PORT = "47313";
const { shapes } = await import("../dist/core.js");
const { planFrames, planShots, planStoryboard, EDIT_LEAD, CARD_LEAD } = await import("../dist/storyboard.js");
const generateSchema = z.object(shapes.generate);

const dir = join(base, "frames 圖");
mkdirSync(dir, { recursive: true });
const mk = (n) => {
  const f = join(dir, n);
  writeFileSync(f, "x");
  return f;
};
const files = [mk("scene-01.jpeg"), mk("scene-02.png"), mk("scene-03.webp"), mk("scene-04.jpeg")];
after(() => {
  try { rmSync(base, { recursive: true, force: true }); } catch {}
});

test("planFrames: N+1 image scenes, one aspect, verbatim card, chained references", () => {
  const card = "Mia, 8, red raincoat, yellow boots. Flat watercolour.\nNo text.";
  const frames = ["Mia at the door", "Mia in the garden", "Mia under a tree", "Mia home again"];
  const plan = planFrames({ phase: "frames", project: "Rain", aspect_ratio: "9:16", setting_card: card, frames, model: "Nano Banana 3" });
  assert.equal(plan.project, "Rain");
  assert.equal(plan.scenes.length, 4);
  plan.scenes.forEach((s, i) => {
    assert.equal(s.type, "image");
    assert.equal(s.aspect_ratio, "9:16");
    assert.ok(s.prompt.includes(card), "card verbatim"); if (i === 0) assert.ok(s.prompt.startsWith(card)); else { assert.ok(s.prompt.startsWith(EDIT_LEAD + frames[i]), "edit wording first"); assert.ok(s.prompt.endsWith(CARD_LEAD + card), "card last"); }
    assert.ok(s.prompt.includes(frames[i]));
    assert.equal(s.model, "Nano Banana 3");
    if (i === 0) assert.ok(!s.reference_previous);
    else assert.equal(s.reference_previous, true);
  });
  const parsed = generateSchema.parse(plan);
  assert.equal(parsed.scenes.length, 4);
  parsed.scenes.forEach((s, i) => {
    assert.equal(s.type, "image", `frame ${i} type`);
    assert.equal(s.aspect_ratio, "9:16", `frame ${i} aspect_ratio`);
    assert.equal(s.reference_previous, i === 0 ? undefined : true, `frame ${i} reference_previous`);
  });
});

test("planFrames without a card: frame 1 as is, later frames worded as an edit", () => {
  const plan = planFrames({ phase: "frames", project: "P", aspect_ratio: "16:9", frames: ["a", "b"] });
  assert.deepEqual(plan.scenes.map((s) => s.prompt), ["a", EDIT_LEAD + "b"]);
  generateSchema.parse(plan);
});

test("planShots: shot k runs frame k-1 to frame k, settings carried", () => {
  const plan = planShots({
    phase: "videos", project: "Rain", aspect_ratio: "16:9", frame_files: files, resolution: "720p", max_credits: 40,
    shots: [{ prompt: "one" }, { prompt: "two", duration: 10, max_credits: 60 }, { prompt: "three", duration: 5 }],
  });
  assert.equal(plan.scenes.length, 3);
  plan.scenes.forEach((s, k) => {
    assert.equal(s.type, "video");
    assert.equal(s.aspect_ratio, "16:9");
    assert.equal(s.first_frame, files[k]);
    assert.equal(s.last_frame, files[k + 1]);
    assert.equal(s.resolution, "720p");
    if (k > 0) assert.equal(s.first_frame, plan.scenes[k - 1].last_frame);
  });
  assert.deepEqual(plan.scenes.map((s) => s.duration), [8, 10, 5]);
  assert.deepEqual(plan.scenes.map((s) => s.max_credits), [40, 60, 40]);
  const parsed = generateSchema.parse(plan);
  assert.equal(parsed.scenes[0].max_credits, 40);
  // what survives parsing is what Flow will be given: nothing may be stripped from any shot
  assert.equal(parsed.scenes.length, 3);
  parsed.scenes.forEach((s, k) => {
    assert.equal(s.first_frame, files[k], `shot ${k} first_frame`);
    assert.equal(s.last_frame, files[k + 1], `shot ${k} last_frame`);
    assert.equal(s.duration, plan.scenes[k].duration, `shot ${k} duration`);
    assert.equal(s.aspect_ratio, "16:9", `shot ${k} aspect_ratio`);
    assert.equal(s.type, "video", `shot ${k} type`);
  });
});

test("planShots without any max_credits leaves the schema default of 25", () => {
  const plan = planShots({ phase: "videos", project: "P", aspect_ratio: "9:16", frame_files: files.slice(0, 2), shots: [{ prompt: "x" }] });
  assert.equal(plan.scenes[0].max_credits, undefined);
  assert.equal(generateSchema.parse(plan).scenes[0].max_credits, 25);
});

test("planStoryboard dispatches on phase", () => {
  assert.equal(planStoryboard({ phase: "frames", project: "P", aspect_ratio: "16:9", frames: ["a", "b"] }).scenes[0].type, "image");
  assert.equal(planStoryboard({ phase: "videos", project: "P", aspect_ratio: "16:9", frame_files: files.slice(0, 2), shots: [{ prompt: "x" }] }).scenes[0].type, "video");
});

test("validation errors", () => {
  const f = { phase: "frames", project: "P", aspect_ratio: "16:9", frames: ["a", "b"] };
  const v = { phase: "videos", project: "P", aspect_ratio: "16:9", frame_files: files, shots: [{ prompt: "1" }, { prompt: "2" }, { prompt: "3" }] };
  assert.throws(() => planFrames({ ...f, aspect_ratio: undefined }), /aspect_ratio/);
  assert.throws(() => planFrames({ ...f, aspect_ratio: "4:3" }), /aspect_ratio/);
  assert.throws(() => planFrames({ ...f, frames: ["only one"] }), /at least 2/);
  assert.throws(() => planFrames({ ...f, frames: undefined }), /frames/);
  assert.throws(() => planShots({ ...v, aspect_ratio: undefined }), /aspect_ratio/);
  assert.throws(() => planShots({ ...v, shots: v.shots.slice(0, 2) }), /need 3 frame_files/);
  assert.throws(() => planShots({ ...v, shots: [...v.shots, { prompt: "4" }] }), /need 5 frame_files/);
  assert.throws(() => planShots({ ...v, frame_files: [files[0], "relative/a.png", files[2], files[3]] }), /absolute/);
  assert.throws(() => planShots({ ...v, frame_files: [files[0], join(dir, "missing.png"), files[2], files[3]] }), /does not exist/);
  assert.throws(() => planShots({ ...v, frame_files: [files[0], mk("clip.mp4"), files[2], files[3]] }), /not an image/);
  assert.throws(() => planShots({ ...v, shots: [{ prompt: "1", duration: 2 }, v.shots[1], v.shots[2]] }), /duration/);
  assert.throws(() => planShots({ ...v, shots: undefined }), /shots/);
});
