import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { downloadsNow, waitForDownloadedFile, sniffExtension } from "../dist/downloads.js";

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(40, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 2)]);
const PDF =Buffer.from("%PDF-1.7 hello world, not media at all");

function env() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "flow-dl-test-"));
  const priv = path.join(root, "private");
  const sys = path.join(root, "system");
  fs.mkdirSync(priv);
  fs.mkdirSync(sys);
  let t = 1_000_000;
  const clock = { now: () => t, sleep: async (ms) => { t += ms; } };
  const cleanup = () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} };
  return { root, priv, sys, clock, cleanup, advance: (ms) => (t += ms) };
}
const touch = (p, buf, mtimeMs) => {
  fs.writeFileSync(p, buf);
  if (mtimeMs) fs.utimesSync(p, mtimeMs / 1000, mtimeMs / 1000);
};
const base = (e, extra = {}) => ({ privateDir: e.priv, systemDir: e.sys, before: downloadsNow([e.priv, e.sys]), since: 0, timeoutMs: 20_000, ...e.clock, ...extra });

test("two new private files: returns newest, no timeout", async () => {
  const e = env();
  try {
    const o = base(e);
    touch(path.join(e.priv, "a"), MP4, Date.now() - 5000);
    touch(path.join(e.priv, "b"), MP4, Date.now() - 1000);
    assert.equal(await waitForDownloadedFile(o), path.join(e.priv, "b"));
  } finally { e.cleanup(); }
});

test("unrelated pdf in system dir is never returned and stays byte-identical", async () => {
  const e = env();
  try {
    const o = base(e, { timeoutMs: 10_000, preferSystemNow: true });
    const p = path.join(e.sys, "report.pdf");
    touch(p, PDF);
    await assert.rejects(waitForDownloadedFile(o), /no file arrived/);
    assert.ok(fs.existsSync(p));
    assert.deepEqual(fs.readFileSync(p), PDF);
  } finally { e.cleanup(); }
});

test("mp4-magic file in system dir is copied into private dir; original untouched", async () => {
  const e = env();
  try {
    const o = base(e, { preferSystemNow: true });
    const p = path.join(e.sys, "bare-id-no-extension");
    touch(p, MP4);
    const got = await waitForDownloadedFile(o);
    assert.equal(path.dirname(got), e.priv);
    assert.ok(got.endsWith(".mp4"));
    assert.ok(fs.existsSync(p));
    assert.deepEqual(fs.readFileSync(got), MP4);
    assert.deepEqual(fs.readFileSync(p), MP4);
  } finally { e.cleanup(); }
});

test("system dir is not consulted before the grace period unless preferSystemNow", async () => {
  const e = env();
  try {
    const o = base(e, { graceMs: 3000, timeoutMs: 2000 });
    touch(path.join(e.sys, "x"), MP4);
    await assert.rejects(waitForDownloadedFile(o), /no file arrived/);
    const o2 = base(e, { graceMs: 3000, timeoutMs: 10_000, before: new Set() });
    const got = await waitForDownloadedFile(o2);
    assert.equal(path.dirname(got), e.priv);
  } finally { e.cleanup(); }
});

test("system file older than since is ignored", async () => {
  const e = env();
  try {
    touch(path.join(e.sys, "old.mp4"), MP4);
    // birthtime cannot be backdated, so put `since` well after the file's mtime and birthtime instead.
    const o = base(e, { before: new Set(), since: Date.now() + 3_600_000, preferSystemNow: true, timeoutMs: 5000 });
    await assert.rejects(waitForDownloadedFile(o), /no file arrived/);
    // and the same file is accepted when `since` is before it
    const got = await waitForDownloadedFile({ ...o, since: Date.now() - 60_000 });
    assert.equal(path.dirname(got), e.priv);
  } finally { e.cleanup(); }
});

test("file deleted between readdir and stat does not throw", async () => {
  const e = env();
  try {
    const o = base(e);
    touch(path.join(e.priv, "ghost"), MP4);
    let n = 0;
    const origStat = fs.statSync;
    // Delete the file right as the first poll sleeps, then supply a real file on the next poll.
    const clock = { now: e.clock.now, sleep: async (ms) => {
      n++;
      if (n === 1) { fs.rmSync(path.join(e.priv, "ghost")); }
      if (n === 2) touch(path.join(e.priv, "real"), MP4);
      await e.clock.sleep(ms);
    } };
    assert.equal(await waitForDownloadedFile({ ...o, ...clock }), path.join(e.priv, "real"));
    void origStat;
  } finally { e.cleanup(); }
});

test(".crdownload ignored, then picked after rename", async () => {
  const e = env();
  try {
    const o = base(e);
    touch(path.join(e.priv, "dl.crdownload"), MP4);
    let n = 0;
    const clock = { now: e.clock.now, sleep: async (ms) => {
      n++;
      if (n === 5) fs.renameSync(path.join(e.priv, "dl.crdownload"), path.join(e.priv, "dl"));
      await e.clock.sleep(ms);
    } };
    const got = await waitForDownloadedFile({ ...o, ...clock });
    assert.equal(got, path.join(e.priv, "dl"));
    assert.ok(n >= 5);
  } finally { e.cleanup(); }
});

test("names present in the before snapshot are ignored; timeout throws", async () => {
  const e = env();
  try {
    touch(path.join(e.priv, "pre"), MP4);
    touch(path.join(e.priv, ".hidden"), MP4);
    const o = base(e, { timeoutMs: 3000 });
    await assert.rejects(waitForDownloadedFile(o), /no file arrived/);
  } finally { e.cleanup(); }
});

test("system-dir media file already in the before snapshot is never taken, even long past the grace period", async () => {
  const e = env();
  try {
    const p = path.join(e.sys, "already-there");
    touch(p, MP4);
    const o = base(e, { graceMs: 3000, timeoutMs: 20_000 }); // snapshot taken AFTER the file exists
    assert.ok(o.before.has(`${e.sys}/already-there`));
    await assert.rejects(waitForDownloadedFile(o), /no file arrived/);
    assert.deepEqual(fs.readFileSync(p), MP4);
    assert.deepEqual(fs.readdirSync(e.priv), [], "nothing was copied into the private dir");
  } finally { e.cleanup(); }
});

test("a growing private .crdownload keeps the system folder off-limits past the grace period", async () => {
  const e = env();
  try {
    const o = base(e, { graceMs: 3000, timeoutMs: 60_000 });
    const part = path.join(e.priv, "x.crdownload");
    touch(part, MP4);
    const stranger = path.join(e.sys, "holiday.jpg");
    let n = 0;
    const clock = { now: e.clock.now, sleep: async (ms) => {
      n++;
      if (n === 2) touch(stranger, JPEG); // the user's own download, in the system folder
      if (n < 60) fs.appendFileSync(part, "more"); // still arriving for 15 s, far past graceMs
      if (n === 60) fs.renameSync(part, path.join(e.priv, "x"));
      await e.clock.sleep(ms);
    } };
    const got = await waitForDownloadedFile({ ...o, ...clock });
    assert.equal(got, path.join(e.priv, "x"));
    assert.ok(n >= 60, "the private file must be what ends the wait");
    assert.deepEqual(fs.readFileSync(stranger), JPEG);
    assert.deepEqual(fs.readdirSync(e.priv), ["x"]);
  } finally { e.cleanup(); }
});

test("system folder is consulted again once the private .crdownload is gone and the grace has passed", async () => {
  const e = env();
  try {
    const o = base(e, { graceMs: 3000, timeoutMs: 60_000 });
    const part = path.join(e.priv, "x.crdownload");
    touch(part, MP4);
    touch(path.join(e.sys, "fallback.jpg"), JPEG);
    let n = 0;
    const clock = { now: e.clock.now, sleep: async (ms) => {
      n++;
      if (n === 8) fs.rmSync(part); // download cancelled
      await e.clock.sleep(ms);
    } };
    const got = await waitForDownloadedFile({ ...o, ...clock });
    assert.equal(path.dirname(got), e.priv);
    assert.ok(got.endsWith(".jpeg"));
    assert.ok(n > 8 + 3000 / 250 - 2, "waited out the grace after the last private activity");
  } finally { e.cleanup(); }
});

test("isAborted ends the wait with a clear error", async () => {
  const e = env();
  try {
    let closed = false;
    let n = 0;
    const clock = { now: e.clock.now, sleep: async (ms) => { if (++n === 3) closed = true; await e.clock.sleep(ms); } };
    const o = base(e, { timeoutMs: 600_000, isAborted: () => closed, ...clock });
    await assert.rejects(waitForDownloadedFile(o), /Flow tab was closed while waiting for the download/);
    assert.ok(n <= 4, `stopped promptly (${n} polls)`);
  } finally { e.cleanup(); }
});

test("invariant: whatever is returned lies inside the private dir", async () => {
  const e = env();
  try {
    const o = base(e, { preferSystemNow: true });
    touch(path.join(e.sys, "s1"), MP4);
    touch(path.join(e.sys, "s2.pdf"), PDF);
    const got = await waitForDownloadedFile(o);
    assert.ok(path.relative(e.priv, got) && !path.relative(e.priv, got).startsWith(".."));
    assert.equal(sniffExtension(got), ".mp4");
  } finally { e.cleanup(); }
});

test("sniffExtension: unknown is null", () => {
  const e = env();
  try {
    const p = path.join(e.root, "u");
    fs.writeFileSync(p, PDF);
    assert.equal(sniffExtension(p), null);
  } finally { e.cleanup(); }
});
