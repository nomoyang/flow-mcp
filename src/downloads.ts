import { closeSync, copyFileSync, existsSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, relative, isAbsolute, resolve } from "node:path";

// Finds the file Chrome just downloaded. The private folder is the tool's own; the system Downloads folder is only a
// fallback for when the download-behaviour override got reset. Nothing in the system folder is ever moved, renamed
// or deleted: an acceptable candidate there is COPIED into the private folder and the copy's path is returned, so
// the only paths this module returns are inside the private folder.

// When each snapshot was taken, so a later wait can tell "arrived after the snapshot" from "was always there".
const snapshotTimes = new WeakMap<Set<string>, number>();

// Everything already sitting in the watched folders, so a new arrival can be told apart from what was there before.
export function downloadsNow(dirs: (string | null)[], now: () => number = Date.now): Set<string> {
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    try {
      for (const f of readdirSync(dir)) seen.add(`${dir}/${f}`);
    } catch {
      // A folder that cannot be listed simply contributes nothing.
    }
  }
  snapshotTimes.set(seen, now());
  return seen;
}

export const snapshotTime = (before: Set<string>): number | undefined => snapshotTimes.get(before);

// The extension for what the leading bytes say the file is, or null when it is neither media nor a ZIP.
export function sniffExtension(file: string): string | null {
  const head = Buffer.alloc(12);
  const fd = openSync(file, "r");
  try {
    readSync(fd, head, 0, 12, 0);
  } finally {
    closeSync(fd);
  }
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return ".jpeg";
  if (head[0] === 0x89 && head.subarray(1, 4).toString("latin1") === "PNG") return ".png";
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return ".webp";
  if (head.subarray(4, 8).toString("latin1") === "ftyp") return ".mp4";
  if (head.subarray(0, 4).toString("latin1") === "GIF8") return ".gif";
  // Flow hands back a ZIP when one tile holds several takes (a generation made at x2-x4): the takes come bundled.
  if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) return ".zip";
  return null;
}

// Chrome's "allowAndName" writes each download under a bare id with NO extension, so name the file after what it is.
// Unknown stays ".bin" here (callers that rename); the watcher itself never accepts an unknown file from the system
// folder.
export function extensionOf(file: string): string {
  return sniffExtension(file) ?? ".bin";
}

export interface WaitOptions {
  privateDir: string;
  systemDir: string | null;
  before: Set<string>;
  // Epoch ms of the snapshot; system-folder files older than this are ignored. Defaults to when `before` was taken.
  since?: number;
  timeoutMs: number;
  pollMs?: number;
  // How long the private folder must stay empty of new candidates before the system folder is considered.
  graceMs?: number;
  // True when the download-behaviour call failed, so the system folder is considered at once.
  preferSystemNow?: boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  // Polled every round; when it returns true the wait ends with an error (the Flow tab was closed).
  isAborted?: () => boolean;
}

// Filesystems with coarse timestamps can stamp a file a moment before the snapshot instant.
const MTIME_SLACK_MS = 1000;

interface Seen {
  size: number;
  steady: number; // consecutive polls with the same non-zero size
}

function statOrNull(path: string) {
  try {
    const st = statSync(path);
    return st.isFile() ? st : null;
  } catch {
    return null; // vanished between readdir and stat (ENOENT) or unreadable: not a candidate this round
  }
}

function listNew(dir: string, before: Set<string>): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const f of names) {
    if (before.has(`${dir}/${f}`) || f.endsWith(".crdownload") || f.startsWith(".")) continue;
    out.push(join(dir, f));
  }
  return out;
}

// True while a download of ours is still arriving: a .crdownload in the private folder that was not there at the snapshot.
function privateInProgress(dir: string, before: Set<string>): boolean {
  try {
    return readdirSync(dir).some((f) => f.endsWith(".crdownload") && !f.startsWith(".") && !before.has(`${dir}/${f}`));
  } catch {
    return false;
  }
}

const inside = (dir: string, file: string) => {
  const rel = relative(resolve(dir), resolve(file));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

export async function waitForDownloadedFile(opts: WaitOptions): Promise<string> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = opts.pollMs ?? 250;
  const graceMs = opts.graceMs ?? 3000;
  const since = opts.since ?? snapshotTime(opts.before) ?? now();
  const started = now();
  const deadline = started + opts.timeoutMs;
  const tracked = new Map<string, Seen>();
  const knownPrivate = new Set<string>();
  let lastNewPrivateAt = started;

  const track = (path: string, size: number): boolean => {
    const prev = tracked.get(path);
    if (prev && prev.size === size && size > 0) {
      prev.steady++;
    } else tracked.set(path, { size, steady: 0 });
    return (tracked.get(path)?.steady ?? 0) >= 1 && size > 0;
  };

  while (now() < deadline) {
    await sleep(pollMs);
    if (opts.isAborted?.()) throw new Error("the Flow tab was closed while waiting for the download");

    // Private folder first.
    const stablePrivate: { path: string; mtime: number }[] = [];
    for (const path of listNew(opts.privateDir, opts.before)) {
      if (!knownPrivate.has(path)) {
        knownPrivate.add(path);
        lastNewPrivateAt = now();
      }
      const st = statOrNull(path);
      if (!st) {
        tracked.delete(path);
        continue;
      }
      if (track(path, st.size)) stablePrivate.push({ path, mtime: st.mtimeMs });
    }
    if (stablePrivate.length) {
      stablePrivate.sort((a, b) => b.mtime - a.mtime);
      return stablePrivate[0].path;
    }

    // A private download still in progress counts as private activity: the system folder stays off-limits while it lasts
    // and for graceMs after it ends (unless told to go there at once).
    if (!opts.preferSystemNow && privateInProgress(opts.privateDir, opts.before)) lastNewPrivateAt = now();

    // The system folder only once the private one has had nothing new for a while, or when told to go there at once.
    if (!opts.systemDir) continue;
    if (!opts.preferSystemNow && now() - lastNewPrivateAt < graceMs) continue;
    const stableSystem: { path: string; mtime: number; ext: string }[] = [];
    for (const path of listNew(opts.systemDir, opts.before)) {
      const st = statOrNull(path);
      if (!st) {
        tracked.delete(path);
        continue;
      }
      if (Math.max(st.mtimeMs, st.birthtimeMs) < since - MTIME_SLACK_MS) continue;
      if (!track(path, st.size)) continue;
      let ext: string | null;
      try {
        ext = sniffExtension(path);
      } catch {
        continue;
      }
      if (!ext) continue; // not media or a ZIP: somebody else's file
      stableSystem.push({ path, mtime: st.mtimeMs, ext });
    }
    if (stableSystem.length) {
      stableSystem.sort((a, b) => b.mtime - a.mtime);
      const pick = stableSystem[0];
      const copy = join(opts.privateDir, `from-system-${now()}-${randomBytes(4).toString("hex")}${pick.ext}`);
      try {
        copyFileSync(pick.path, copy);
      } catch {
        tracked.delete(pick.path);
        continue; // locked or gone; try again next round
      }
      if (!inside(opts.privateDir, copy)) throw new Error("internal: download copy escaped the private folder");
      return copy;
    }
  }
  throw new Error(
    opts.systemDir
      ? "Flow started the download but no file arrived in either the tool's folder or the system Downloads folder."
      : "Flow started the download but no file arrived in the tool's folder.",
  );
}
