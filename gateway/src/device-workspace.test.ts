import test from "node:test";
import assert from "node:assert/strict";
import { withPlainPaths, plainRoot, withContentSha256, matchWorkspaceRoute, workspaceRisk, workspaceRole, workspaceStep, workspaceHasBody, FILE_VIEW_MAX_BYTES } from "./device-workspace.js";
import { actionRisk, parseAgentAction } from "./protocol.js";

const dev = "0f8fad5b-d9cb-469f-a165-70867728950e";
const sid = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const q = (s = "") => new URLSearchParams(s);

test("matches the terminal and files routes by method", () => {
  assert.deepEqual(matchWorkspaceRoute("GET", `/api/devices/${dev}/terminal`)?.route, { op: "terminal_list" });
  assert.deepEqual(matchWorkspaceRoute("POST", `/api/devices/${dev}/terminal`)?.route, { op: "terminal_start" });
  assert.deepEqual(matchWorkspaceRoute("GET", `/api/devices/${dev}/terminal/${sid}`)?.route, { op: "terminal_read", sessionId: sid });
  assert.deepEqual(matchWorkspaceRoute("DELETE", `/api/devices/${dev}/terminal/${sid}`)?.route, { op: "terminal_stop", sessionId: sid });
  assert.deepEqual(matchWorkspaceRoute("POST", `/api/devices/${dev}/terminal/${sid}/input`)?.route, { op: "terminal_input", sessionId: sid });
  assert.deepEqual(matchWorkspaceRoute("POST", `/api/devices/${dev}/terminal/${sid}/resize`)?.route, { op: "terminal_resize", sessionId: sid });
  assert.deepEqual(matchWorkspaceRoute("GET", `/api/devices/${dev}/files`)?.route, { op: "files_list" });
  assert.deepEqual(matchWorkspaceRoute("GET", `/api/devices/${dev}/files/content`)?.route, { op: "files_read" });
  assert.deepEqual(matchWorkspaceRoute("PUT", `/api/devices/${dev}/files/content`)?.route, { op: "files_write" });
  assert.deepEqual(matchWorkspaceRoute("POST", `/api/devices/${dev}/files/mkdir`)?.route, { op: "files_mkdir" });
  assert.deepEqual(matchWorkspaceRoute("POST", `/api/devices/${dev}/files/move`)?.route, { op: "files_move" });
  assert.deepEqual(matchWorkspaceRoute("POST", `/api/devices/${dev}/files/delete`)?.route, { op: "files_delete" });
  assert.equal(matchWorkspaceRoute("GET", `/api/devices/${dev.toUpperCase()}/files`)?.deviceId, dev);
});

test("rejects other methods and paths", () => {
  assert.equal(matchWorkspaceRoute("PUT", `/api/devices/${dev}/terminal`), null);
  assert.equal(matchWorkspaceRoute("GET", `/api/devices/${dev}/terminal/${sid}/input`), null);
  assert.equal(matchWorkspaceRoute("POST", `/api/devices/${dev}/files`), null);
  assert.equal(matchWorkspaceRoute("GET", `/api/devices/${dev}/files/delete`), null);
  assert.equal(matchWorkspaceRoute("GET", `/api/devices/not-a-uuid/files`), null);
  assert.equal(matchWorkspaceRoute("GET", `/api/devices/${dev}/terminal/not-a-uuid`), null);
  assert.equal(matchWorkspaceRoute("GET", `/api/devices/${dev}/processes`), null);
});

test("shells and deleting are the admin's, edits the operator's, reading the viewer's", () => {
  const role = (m: string, p: string) => workspaceRole(matchWorkspaceRoute(m, p)!.route);
  assert.equal(role("POST", `/api/devices/${dev}/terminal`), "admin");
  assert.equal(role("POST", `/api/devices/${dev}/terminal/${sid}/input`), "admin");
  assert.equal(role("GET", `/api/devices/${dev}/terminal/${sid}`), "admin");
  assert.equal(role("DELETE", `/api/devices/${dev}/terminal/${sid}`), "admin");
  assert.equal(role("POST", `/api/devices/${dev}/files/delete`), "admin");
  assert.equal(role("PUT", `/api/devices/${dev}/files/content`), "operator");
  assert.equal(role("POST", `/api/devices/${dev}/files/move`), "operator");
  assert.equal(role("GET", `/api/devices/${dev}/files/content`), "viewer");
  assert.equal(role("GET", `/api/devices/${dev}/files`), "viewer");
});

test("every built action is valid and approval matches the action's risk", () => {
  const cases: Array<[string, string, string, unknown]> = [
    ["GET", `/api/devices/${dev}/terminal`, "", undefined],
    ["POST", `/api/devices/${dev}/terminal`, "", { cols: 120, rows: 40 }],
    ["GET", `/api/devices/${dev}/terminal/${sid}`, "", undefined],
    ["DELETE", `/api/devices/${dev}/terminal/${sid}`, "", undefined],
    ["POST", `/api/devices/${dev}/terminal/${sid}/input`, "", { dataBase64: Buffer.from("ls\r").toString("base64") }],
    ["POST", `/api/devices/${dev}/terminal/${sid}/resize`, "", { cols: 80, rows: 24 }],
    ["GET", `/api/devices/${dev}/files`, "path=/home", undefined],
    ["GET", `/api/devices/${dev}/files/content`, "path=/home/a.txt", undefined],
    ["PUT", `/api/devices/${dev}/files/content`, "", { path: "/home/a.txt", contentBase64: "aGk=", expectedSha256: "A".repeat(64) }],
    ["POST", `/api/devices/${dev}/files/mkdir`, "", { path: "/home/new" }],
    ["POST", `/api/devices/${dev}/files/move`, "", { source: "/home/a", destination: "/home/b" }],
    ["POST", `/api/devices/${dev}/files/delete`, "", { path: "/home/b", recursive: true }],
  ];
  for (const [method, path, query, body] of cases) {
    const route = matchWorkspaceRoute(method, path)!.route;
    assert.equal(workspaceHasBody(route), body !== undefined, `${method} ${path} body`);
    const step = workspaceStep(route, q(query), body)!;
    assert.deepEqual(parseAgentAction(step.action), step.action, `${route.op} parses`);
    assert.equal(step.approve, actionRisk(step.action.kind) === "high", `${route.op} approval`);
    assert.equal(workspaceRisk(step), step.approve ? "high" : step.audit ? "medium" : "low");
  }
});

test("details of the built actions", () => {
  const start = workspaceStep({ op: "terminal_start" }, q(), {})!;
  assert.deepEqual(start.action, { kind: "terminal_start", cols: 100, rows: 30 });
  assert.equal(start.audit, "app.terminal_start");
  const write = workspaceStep({ op: "files_write" }, q(), { path: "/x", contentBase64: "", expectedSha256: "AB".repeat(32) })!;
  assert.deepEqual(write.action, { kind: "fs_write", path: "/x", contentBase64: "", expectedSha256: "ab".repeat(32), withUndo: true });
  const fresh = workspaceStep({ op: "files_write" }, q(), { path: "/new", contentBase64: "aGk=" })!;
  assert.deepEqual(fresh.action, { kind: "fs_write", path: "/new", contentBase64: "aGk=" }, "a new file has no undo");
  const read = workspaceStep({ op: "files_read" }, q("path=/x"), undefined)!;
  assert.deepEqual(read.action, { kind: "fs_read", path: "/x", maxBytes: FILE_VIEW_MAX_BYTES });
  assert.equal(workspaceStep({ op: "files_list" }, q(), undefined), null, "no path → allowed folders");
  const input = workspaceStep({ op: "terminal_input", sessionId: sid }, q(), { dataBase64: "bHM=" })!;
  assert.equal(input.audit, null, "keystrokes are not each audited");
});

test("bad input throws", () => {
  assert.throws(() => workspaceStep({ op: "files_read" }, q(), undefined));
  assert.throws(() => workspaceStep({ op: "terminal_input", sessionId: sid }, q(), { dataBase64: "" }));
  assert.throws(() => workspaceStep({ op: "terminal_start" }, q(), { cols: 5 }));
  assert.throws(() => workspaceStep({ op: "terminal_start" }, q(), { shell: "/bin/evil" }), "shell is not chosen by the app");
  assert.throws(() => workspaceStep({ op: "files_move" }, q(), { source: "/a" }));
  assert.throws(() => workspaceStep({ op: "files_write" }, q(), { path: "/a", contentBase64: "x".repeat(FILE_VIEW_MAX_BYTES * 2) }));
});

test("an opened file carries its SHA-256", () => {
  const hi = "8f434346648f6b96df89dda901c5176b10a6d83961dd3c1ac88b59b2dc327aa4";
  assert.equal((withContentSha256({ encoding: "utf8", content: "hi", size: 2 }) as { sha256: string }).sha256, hi);
  assert.equal((withContentSha256({ encoding: "base64", content: "aGk=", size: 2 }) as { sha256: string }).sha256, hi);
  assert.deepEqual(withContentSha256({ error: "x" }), { error: "x" });
});

test("Windows verbatim roots become plain paths", () => {
  assert.equal(plainRoot("\\\\?\\C:\\Users\\a"), "C:\\Users\\a");
  assert.equal(plainRoot("\\\\?\\UNC\\srv\\share"), "\\\\srv\\share");
  assert.equal(plainRoot("/home/a"), "/home/a");
  assert.equal(plainRoot("C:\\x"), "C:\\x");
});

test("folder listings carry plain paths", () => {
  const v = "\\\\?\\C:\\r";
  assert.deepEqual(withPlainPaths({ path: v, items: [{ name: "a", path: v + "\\a", type: "file", size: 1 }] }),
    { path: "C:\\r", items: [{ name: "a", path: "C:\\r\\a", type: "file", size: 1 }] });
  assert.deepEqual(withPlainPaths({ path: "/x", items: [] }), { path: "/x", items: [] });
});
