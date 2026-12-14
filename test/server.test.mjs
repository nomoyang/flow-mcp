import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const freePort = () =>
  new Promise((ok, fail) => {
    const s = net.createServer();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });

const home = mkdtempSync(join(tmpdir(), "flowmcp-home-"));
const out = mkdtempSync(join(tmpdir(), "flowmcp-out-"));
const port = await freePort();
process.env.FLOW_MCP_HOME = home;
process.env.FLOW_MCP_OUTPUT = out;
process.env.FLOW_MCP_PORT = String(port);

const mod = await import("../dist/server.js");
let token;
const BIG = Buffer.alloc(1000);
for (let i = 0; i < BIG.length; i++) BIG[i] = i % 251;

// Plain http.request so the Host header can be overridden and bodies come back as Buffers.
const call = (path, { method = "GET", headers = {}, body } = {}) =>
  new Promise((ok, fail) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", fail);
    });
    req.on("error", fail);
    req.end(body);
  });

const media = (name, headers) => call(`/media?path=${encodeURIComponent(join(out, name))}&token=${token}`, { headers });

before(async () => {
  const stub = { ping: async () => ({ pong: true }) };
  const role = await mod.startServer(stub);
  assert.equal(role, "owner");
  token = readFileSync(join(home, "token"), "utf8").trim();
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "big.mp4"), BIG);
  writeFileSync(join(out, "empty.mp4"), Buffer.alloc(0));
});

after(async () => {
  await mod.stopServer();
  for (const d of [home, out]) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

test("GET / without a token is 401 and leaks nothing", async () => {
  const r = await call("/");
  assert.equal(r.status, 401);
  assert.ok(!r.body.toString().includes(token));
  assert.match(r.body.toString(), /npm run studio/);
  assert.equal(r.headers["set-cookie"], undefined);
});

test("GET /?token=bad is 401", async () => {
  const r = await call("/?token=bad");
  assert.equal(r.status, 401);
  assert.ok(!r.body.toString().includes(token));
});

test("GET /?token=<t> serves the panel with the token, and sets no cookie", async () => {
  const r = await call(`/?token=${token}`);
  assert.equal(r.status, 200);
  assert.ok(r.body.toString().includes(token));
  assert.equal(r.headers["set-cookie"], undefined);
});

test("studioUrl() holds the token as the only query parameter", () => {
  const u = mod.studioUrl();
  assert.equal(u, `http://127.0.0.1:${port}/?token=${token}`);
  assert.ok(!u.includes("&"));
});

test("tokenMatches never throws and rejects odd input", () => {
  assert.equal(mod.tokenMatches(token, token), true);
  assert.equal(mod.tokenMatches("x", token), false);
  assert.equal(mod.tokenMatches(null, token), false);
  assert.equal(mod.tokenMatches(undefined, token), false);
  assert.equal(mod.tokenMatches("", token), false);
  assert.equal(mod.tokenMatches(token + "0", token), false);
});

test("API needs the token (header)", async () => {
  const no = await call("/api/ping", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(no.status, 401);
  const bad = await call("/api/ping", { method: "POST", headers: { "x-flow-token": "nope" }, body: "{}" });
  assert.equal(bad.status, 401);
  const ok = await call("/api/ping", { method: "POST", headers: { "x-flow-token": token }, body: "{}" });
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body.toString()), { pong: true });
});

test("health and favicon stay open", async () => {
  assert.equal((await call("/api/health")).status, 200);
  assert.equal((await call("/favicon.ico")).status, 204);
});

test("wrong Host is 403", async () => {
  const r = await call("/api/health", { headers: { host: "evil.example:80" } });
  assert.equal(r.status, 403);
});

test("media: bytes=0-99 -> 206", async () => {
  const r = await media("big.mp4", { range: "bytes=0-99" });
  assert.equal(r.status, 206);
  assert.equal(r.headers["content-range"], "bytes 0-99/1000");
  assert.equal(r.headers["content-length"], "100");
  assert.deepEqual(r.body, BIG.subarray(0, 100));
});

test("media: open-ended bytes=900- -> 206 to the end", async () => {
  const r = await media("big.mp4", { range: "bytes=900-" });
  assert.equal(r.status, 206);
  assert.equal(r.headers["content-range"], "bytes 900-999/1000");
  assert.deepEqual(r.body, BIG.subarray(900));
});

test("media: end beyond size is clamped", async () => {
  const r = await media("big.mp4", { range: "bytes=990-5000" });
  assert.equal(r.status, 206);
  assert.equal(r.headers["content-range"], "bytes 990-999/1000");
});

test("media: suffix bytes=-50 -> the LAST 50 bytes", async () => {
  const r = await media("big.mp4", { range: "bytes=-50" });
  assert.equal(r.status, 206);
  assert.equal(r.headers["content-range"], "bytes 950-999/1000");
  assert.equal(r.body.length, 50);
  assert.deepEqual(r.body, BIG.subarray(950));
});

test("media: unsatisfiable single ranges -> 416 with content-range bytes */size", async () => {
  for (const range of ["bytes=500-100", "bytes=1000-", "bytes=5000-", "bytes=-0"]) {
    const r = await media("big.mp4", { range });
    assert.equal(r.status, 416, range);
    assert.equal(r.headers["content-range"], "bytes */1000", range);
  }
});

test("media: invalid or unsupported Range headers are ignored (RFC 9110): 200 with the whole body", async () => {
  for (const range of ["junk", "bytes=", "bytes=-", "bytes=a-b", "bytes=1-2,5-6", "items=0-5", "bytes=0-5,"]) {
    const r = await media("big.mp4", { range });
    assert.equal(r.status, 200, range);
    assert.equal(r.headers["content-range"], undefined, range);
    assert.equal(r.headers["content-length"], "1000", range);
    assert.deepEqual(r.body, BIG, range);
  }
});

test("media: zero-byte file with a Range -> 416", async () => {
  const r = await media("empty.mp4", { range: "bytes=0-" });
  assert.equal(r.status, 416);
  assert.equal(r.headers["content-range"], "bytes */0");
});

test("media: no Range still serves the whole file, and the server is alive after the bad ranges", async () => {
  const r = await media("big.mp4");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, BIG);
  assert.equal((await call("/api/health")).status, 200);
});

test("media: path outside the output folder is 404", async () => {
  const r = await call(`/media?path=${encodeURIComponent(join(home, "token"))}&token=${token}`);
  assert.equal(r.status, 404);
});
