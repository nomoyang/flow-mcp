import test from "node:test";
import assert from "node:assert/strict";
import { classifyCdp } from "../dist/chrome.js";

const good = JSON.stringify({ Browser: "Edg/130", "Protocol-Version": "1.3", webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/browser/x" });

test("null status is down", () => assert.equal(classifyCdp(null, ""), "down"));
test("real DevTools answer is cdp (any brand)", () => assert.equal(classifyCdp(200, good), "cdp"));
test("missing webSocketDebuggerUrl is foreign", () => assert.equal(classifyCdp(200, JSON.stringify({ "Protocol-Version": "1.3" })), "foreign"));
test("missing Protocol-Version is foreign", () => assert.equal(classifyCdp(200, JSON.stringify({ webSocketDebuggerUrl: "ws://x" })), "foreign"));
test("non-string webSocketDebuggerUrl is foreign", () => assert.equal(classifyCdp(200, JSON.stringify({ webSocketDebuggerUrl: 1, "Protocol-Version": "1.3" })), "foreign"));
test("HTML body is foreign", () => assert.equal(classifyCdp(200, "<html>hi</html>"), "foreign"));
test("404 is foreign", () => assert.equal(classifyCdp(404, good), "foreign"));
test("JSON null is foreign", () => assert.equal(classifyCdp(200, "null"), "foreign"));
