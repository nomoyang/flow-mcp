import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { moveFile, psQuote } from "../dist/platform.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "flow-plat-test-"));
const errno = (code) => Object.assign(new Error(code), { code });

test("moveFile: EXDEV falls back to copy then unlink", () => {
  const calls = [];
  moveFile("a", "b", {
    rename: () => { throw errno("EXDEV"); },
    copy: (s, d) => calls.push(["copy", s, d]),
    unlink: (p) => calls.push(["unlink", p]),
    sleep: () => calls.push(["sleep"]),
  });
  assert.deepEqual(calls, [["copy", "a", "b"], ["unlink", "a"]]);
});

test("moveFile: EBUSY then success retries without copying", () => {
  let n = 0;
  const sleeps = [];
  moveFile("a", "b", {
    rename: () => { if (++n < 3) throw errno("EBUSY"); },
    copy: () => assert.fail("no copy"),
    unlink: () => assert.fail("no unlink"),
    sleep: (ms) => sleeps.push(ms),
  });
  assert.equal(n, 3);
  assert.deepEqual(sleeps, [200, 200]);
});

test("moveFile: exhausted EPERM retries copy", () => {
  let renames = 0, copied = false;
  moveFile("a", "b", { rename: () => { renames++; throw errno("EPERM"); }, copy: () => { copied = true; }, unlink: () => {}, sleep: () => {} });
  assert.equal(renames, 5);
  assert.ok(copied);
});

test("moveFile: other errors propagate", () => {
  assert.throws(() => moveFile("a", "b", { rename: () => { throw errno("ENOENT"); }, sleep: () => {} }), /ENOENT/);
});

test("moveFile: unlink failure does not throw, dst exists", () => {
  const d = tmp();
  try {
    const src = path.join(d, "s.bin"), dst = path.join(d, "d.bin");
    fs.writeFileSync(src, "hello");
    moveFile(src, dst, { rename: () => { throw errno("EXDEV"); }, unlink: () => { throw errno("EBUSY"); } });
    assert.equal(fs.readFileSync(dst, "utf8"), "hello");
  } finally { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
});

test("moveFile: real rename", () => {
  const d = tmp();
  try {
    fs.writeFileSync(path.join(d, "s"), "x");
    moveFile(path.join(d, "s"), path.join(d, "t"));
    assert.ok(fs.existsSync(path.join(d, "t")) && !fs.existsSync(path.join(d, "s")));
  } finally { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
});

test("psQuote doubles ASCII and typographic single quotes", () => {
  assert.equal(psQuote("a'b\u2018\u2019\u201A\u201B"), "'a''b\u2018\u2018\u2019\u2019\u201A\u201A\u201B\u201B'");
});

test("psQuote round-trips through real PowerShell", { skip: process.platform !== "win32" }, () => {
  for (const s of ["it's", "it\u2019s", "\u2018quoted\u2019", "$(Get-Date)", "back`tick", "a\u201Ab\u201Bc", "'' \u2019\u2019 $x `n"]) {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; Write-Output ${psQuote(s)}`], { encoding: "utf8" });
    assert.equal(out.replace(/\r?\n$/, ""), s);
  }
});
