import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pipeline } from "node:stream";
import { basename, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { CACHE_DIR as CAPTIONS_DIR } from "./captions.js";
import { HOME_DIR } from "./chrome.js";
import { OUTPUT_ROOT, shapes, type Core } from "./core.js";

export const PORT = Number(process.env.FLOW_MCP_PORT ?? 8787);
export const TOKEN_FILE = join(HOME_DIR, "token");
const UPLOAD_DIR = join(HOME_DIR, "uploads");
const STUDIO_HTML = fileURLToPath(new URL("../studio/index.html", import.meta.url));
const MAX_UPLOAD = 200 * 1024 * 1024;

const MIME: Record<string, string> = {
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".gif": "image/gif",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4",
};

const json = (res: ServerResponse, code: number, data: unknown) => {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
};

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        fail(new Error("Body too large."));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => ok(Buffer.concat(chunks)));
    req.on("error", fail);
  });
}

const inside = (file: string, dir: string) => resolve(file).startsWith(resolve(dir) + sep);

// Constant-time token check: hash both sides so lengths always match, and accept only a real string.
const digest = (s: string) => createHash("sha256").update(s).digest();
export function tokenMatches(given: unknown, token: string): boolean {
  const g = typeof given === "string" ? given : Array.isArray(given) ? String(given[0] ?? "") : "";
  return timingSafeEqual(digest(g), digest(token)) && g.length > 0;
}

// The link that opens the panel. The token is the only query parameter (no "&": Windows opens it through cmd start).
export function studioUrl(): string {
  const base = `http://127.0.0.1:${PORT}/`;
  try {
    const token = readFileSync(TOKEN_FILE, "utf8").trim();
    return token ? `${base}?token=${encodeURIComponent(token)}` : base;
  } catch {
    return base;
  }
}

const NEEDS_LINK_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Flow Studio</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font:18px system-ui,sans-serif;max-width:34em;margin:12vh auto;padding:0 1em;line-height:1.5}</style></head>
<body><h1>Flow Studio needs its private link</h1>
<p>Open Flow Studio with <code>npm run studio</code> or the Flow Studio launcher, which opens the right link for you.</p>
<p>Or ask the assistant for the link: it is the <code>studio</code> field of <code>flow_status</code>.</p>
<p>The link changes every time flow-mcp restarts.</p></body></html>`;

function sendMedia(req: IncomingMessage, res: ServerResponse, file: string) {
  if (!(inside(file, OUTPUT_ROOT) || inside(file, UPLOAD_DIR) || inside(file, CAPTIONS_DIR)) || !existsSync(file)) return json(res, 404, { error: "Not found." });
  const { size } = statSync(file);
  const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
  const header = req.headers.range;
  if (header !== undefined) {
    // RFC 9110: a Range header that is not a single valid "bytes=a-b" / "bytes=a-" / "bytes=-n" is ignored (full body);
    // only a well-formed single range that cannot be satisfied is a 416.
    const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
    if (!m || (!m[1] && !m[2])) return sendWhole(res, file, size, type);
    let start = NaN;
    let end = NaN;
    if (size > 0) {
      if (m[1]) {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
        if (m[2] && Number(m[2]) < start) start = NaN;
      } else {
        const n = Number(m[2]); // suffix: the last n bytes
        if (n > 0) {
          start = Math.max(size - n, 0);
          end = size - 1;
        }
      }
    }
    if (!(start >= 0 && start <= end && start < size)) {
      res.writeHead(416, { "content-range": `bytes */${size}`, "content-length": 0 });
      return void res.end();
    }
    res.writeHead(206, { "content-type": type, "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 });
    return void pipeline(createReadStream(file, { start, end }), res, () => {});
  }
  sendWhole(res, file, size, type);
}

function sendWhole(res: ServerResponse, file: string, size: number, type: string) {
  res.writeHead(200, { "content-type": type, "accept-ranges": "bytes", "content-length": size });
  pipeline(createReadStream(file), res, () => {});
}

export type ServerRole = "owner" | "client" | "none";

let active: Server | undefined;
// Closes the HTTP server started by startServer (used by tests so the process can exit).
export function stopServer(): Promise<void> {
  return new Promise((ok) => {
    if (!active) return ok();
    active.closeAllConnections();
    active.close(() => ok());
  });
}

// Serves the Studio panel and a JSON API on localhost. Returns "client" when another flow-mcp process already
// owns the port (that process owns the Flow tab and the queue), "none" when the port is taken by something else.
export async function startServer(core: Core): Promise<ServerRole> {
  mkdirSync(UPLOAD_DIR, { recursive: true });
  const token = randomBytes(24).toString("hex");
  const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

  const server = createServer(async (req, res) => {
    try {
      // The Host check blocks DNS-rebinding; the token blocks other local pages from driving the queue.
      if (!allowedHosts.has(req.headers.host ?? "")) return json(res, 403, { error: "Bad host." });
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

      if (req.method === "GET" && url.pathname === "/api/health") return json(res, 200, { name: "flow-mcp" });
      if (url.pathname === "/favicon.ico") return void res.writeHead(204).end();
      if (req.method === "GET" && url.pathname === "/") {
        // The page carries the API token, so it is only handed to someone who already holds it (?token=, no cookie).
        if (!tokenMatches(url.searchParams.get("token"), token)) {
          res.writeHead(401, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          return res.end(NEEDS_LINK_HTML);
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(readFileSync(STUDIO_HTML, "utf8").replace("__FLOW_TOKEN__", () => token));
      }

      const given = req.headers["x-flow-token"] ?? url.searchParams.get("token");
      if (!tokenMatches(given, token)) return json(res, 401, { error: "Missing or wrong token." });

      if (req.method === "GET" && url.pathname === "/media") return sendMedia(req, res, url.searchParams.get("path") ?? "");

      if (req.method === "POST" && url.pathname === "/api/upload") {
        const name = basename(url.searchParams.get("name") ?? "upload").replace(/[^\w.-]+/g, "_");
        const path = join(UPLOAD_DIR, `${randomBytes(4).toString("hex")}-${name}`);
        writeFileSync(path, await readBody(req, MAX_UPLOAD));
        return json(res, 200, { path });
      }

      const method = url.pathname.match(/^\/api\/(\w+)$/)?.[1] as keyof Core | undefined;
      if (req.method === "POST" && method && typeof core[method] === "function") {
        const raw = (await readBody(req, 1024 * 1024)).toString() || "{}";
        const shape = (shapes as Record<string, z.ZodRawShape>)[method];
        const args = shape ? z.object(shape).parse(JSON.parse(raw)) : undefined;
        return json(res, 200, await (core[method] as (a: unknown) => Promise<unknown>)(args));
      }
      json(res, 404, { error: "Not found." });
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const message = err instanceof z.ZodError ? err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : err instanceof Error ? err.message : String(err);
      json(res, 400, { error: message });
    }
  });

  active = server;
  const listening = await new Promise<boolean>((ok) => {
    server.once("error", () => ok(false));
    server.listen(PORT, "127.0.0.1", () => ok(true));
  });
  if (listening) {
    mkdirSync(HOME_DIR, { recursive: true });
    writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
    return "owner";
  }
  // The port is taken. Who has it matters enormously: becoming a second LOCAL core means two processes drive the same
  // Flow tab with separate queues, which is how a shot got generated and charged twice while flow_status reported an
  // empty queue (2026-09-20). Claude Desktop starts several of these at once and the owner is often still booting, or
  // busy inside a Playwright call, so one 2 s health check timing out proves nothing.
  for (let attempt = 0; attempt < 8; attempt++) {
    const other = (await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(3000) }).then(
      (r) => r.json(),
      () => null,
    )) as { name?: string } | null;
    if (other?.name === "flow-mcp") return "client";
    // A valid answer from something that is NOT us means the port belongs to an unrelated program, and driving Flow
    // locally is safe.
    if (other) return "none";
    await new Promise((r) => setTimeout(r, 1500));
  }
  // Never confirmed, but something holds the port and it is most likely a busy sibling. Defer to it: a client whose
  // calls fail loudly is far better than a second process silently spending the user's credits.
  return "client";
}
