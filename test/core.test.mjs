import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";

const base = mkdtempSync(join(tmpdir(), "flowmcp-core-"));
process.env.FLOW_MCP_HOME = join(base, "home");
process.env.FLOW_MCP_OUTPUT = join(base, "out");
process.env.FLOW_MCP_PORT = "47311";
const { projectDir, OUTPUT_ROOT } = await import("../dist/core.js");

after(() => {
  try { rmSync(base, { recursive: true, force: true }); } catch {}
});

const inside = (p) => {
  const rel = relative(OUTPUT_ROOT, p);
  return rel !== "" && rel !== ".." && !/^\.\.[\\/]/.test(rel) && !isAbsolute(rel);
};

test("dot names cannot escape the output root", () => {
  for (const bad of ["..", ".", "...", "....", "..  "]) assert.throws(() => projectDir(bad), Error, JSON.stringify(bad));
});

test("traversal inside a longer name stays inside the root", () => {
  assert.ok(inside(projectDir("a/../../b")));
  assert.ok(inside(projectDir("..\\..\\x")));
});

test("empty and symbol-only names are refused", () => {
  assert.throws(() => projectDir(""));
  for (const bad of ["!!!", "___", "-.-", "?? ??", "_-_", "\u{1F600}"]) assert.throws(() => projectDir(bad), /letter or digit/i, JSON.stringify(bad));
  assert.ok(inside(projectDir("a!")));
  assert.ok(inside(projectDir("_1")));
});

test("Windows reserved device names are refused", () => {
  for (const bad of ["CON", "con", "nul.txt", "PRN", "Aux", "COM1", "lpt9.x", "COM9.mp4", "COM\u00B9", "com\u00B2.txt", "COM\u00B3", "LPT\u00B9", "lpt\u00B2", "LPT\u00B3.mp4"]) assert.throws(() => projectDir(bad), /reserved/i, bad);
  assert.ok(inside(projectDir("CONSOLE")));
  assert.ok(inside(projectDir("COM10")));
});

test("non-ASCII names keep their letters and stay distinct", () => {
  const a = projectDir("物理動畫");
  const b = projectDir("因材網");
  assert.notEqual(a, b);
  assert.ok(inside(a) && inside(b));
  assert.ok(a.endsWith("物理動畫"));
});

test("combining marks survive: Thai, Devanagari, decomposed accents", () => {
  const thai = "\u0E2A\u0E27\u0E31\u0E2A\u0E14\u0E35"; // has vowel/tone marks (Mn)
  assert.ok(projectDir(thai).endsWith(thai));
  const deva = "\u0939\u093F\u0928\u094D\u0926\u0940";
  assert.ok(projectDir(deva).endsWith(deva));
  assert.ok(projectDir("e\u0301").endsWith("e\u0301"));
  assert.notEqual(projectDir("e\u0301"), projectDir("e"));
});

test("spaces become underscores, trailing dots and spaces are stripped", () => {
  assert.ok(inside(projectDir("my film")));
  assert.ok(projectDir("my film").endsWith("my_film"));
  assert.equal(projectDir("name."), projectDir("name"));
  assert.equal(projectDir("name. . "), projectDir("name"));
});

test("ordinary names are unchanged", () => {
  assert.ok(projectDir("HotelPromo").endsWith("HotelPromo"));
  assert.ok(projectDir("a-b_c.d").endsWith("a-b_c.d"));
});
