import test from "node:test";
import assert from "node:assert/strict";
import { cleanupRole, cleanupStep, cleanupSupported, matchCleanupRoute } from "./device-cleanup.js";
import { actionRisk, parseAgentAction } from "./protocol.js";

const dev = "0f8fad5b-d9cb-469f-a165-70867728950e";

test("matches the cleanup route by method", () => {
  assert.deepEqual(matchCleanupRoute("GET", `/api/devices/${dev}/cleanup`), { deviceId: dev, route: { op: "cleanup_scan" } });
  assert.deepEqual(matchCleanupRoute("POST", `/api/devices/${dev.toUpperCase()}/cleanup`), { deviceId: dev, route: { op: "cleanup_run" } });
  assert.equal(matchCleanupRoute("DELETE", `/api/devices/${dev}/cleanup`), null);
  assert.equal(matchCleanupRoute("GET", `/api/devices/${dev}/cleanup/x`), null);
  assert.equal(matchCleanupRoute("GET", `/api/devices/nope/cleanup`), null);
});

test("scanning is viewer and needs no approval; cleaning is admin and approved", () => {
  assert.equal(cleanupRole({ op: "cleanup_scan" }), "viewer");
  assert.equal(cleanupRole({ op: "cleanup_run" }), "admin");
  const scan = cleanupStep({ op: "cleanup_scan" }, undefined);
  assert.deepEqual(scan.action, { kind: "server_cleanup_scan" });
  assert.equal(scan.approve, false);
  assert.equal(actionRisk(scan.action.kind), "low");
  const run = cleanupStep({ op: "cleanup_run" }, { ids: ["temp", "recycle-bin", "temp"] });
  assert.deepEqual(run.action, { kind: "server_cleanup_run", ids: ["temp", "recycle-bin"] });
  assert.equal(run.approve, true);
  assert.equal(run.audit, "app.cleanup_run");
  assert.ok(parseAgentAction(run.action));
});

test("refuses bad ids", () => {
  assert.throws(() => cleanupStep({ op: "cleanup_run" }, { ids: [] }));
  assert.throws(() => cleanupStep({ op: "cleanup_run" }, { ids: ["rm -rf"] }));
  assert.throws(() => cleanupStep({ op: "cleanup_run" }, { ids: ["temp"], extra: 1 }));
});

test("linux and windows agents can clean, macOS not yet", () => {
  assert.equal(cleanupSupported("linux"), true);
  assert.equal(cleanupSupported("Windows"), true);
  assert.equal(cleanupSupported("macos"), false);
  assert.equal(cleanupSupported(null), false);
});
