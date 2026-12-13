import assert from "node:assert/strict";
import test from "node:test";

process.env.CONTROL_API_KEY ||= "x".repeat(32);
process.env.APPROVAL_SIGNING_SECRET ||= "y".repeat(32);
process.env.DATABASE_URL ||= "postgres://unused:unused@127.0.0.1:1/unused";

const { centerMayAccess } = await import("./center-link.js");

const DEVICE = "0f8fad5b-d9cb-469f-a165-70867728950e";
const TARGET = "ssh-0123456789abcdef01234567";

test("the desktop app may change trust, run as and the safety net", () => {
  for (const what of ["trust", "run-as", "safety-net"]) {
    assert.equal(centerMayAccess("PUT", `/api/devices/${DEVICE}/${what}`), true, what);
    assert.equal(centerMayAccess("PUT", `/api/ssh-targets/${TARGET}/${what}`), true, what);
  }
  assert.equal(centerMayAccess("GET", "/api/ssh-targets"), true);
});

test("the app may edit command allowlists (adding and removing need no password)", () => {
  assert.equal(centerMayAccess("GET", `/api/devices/${DEVICE}/command-allowlist`), true);
  assert.equal(centerMayAccess("POST", `/api/devices/${DEVICE}/command-allowlist`), true);
  assert.equal(centerMayAccess("POST", `/api/ssh-targets/${TARGET}/command-allowlist`), true);
  assert.equal(centerMayAccess("DELETE", `/api/devices/${DEVICE}/command-allowlist/${DEVICE}`), true);
});

test("the desktop app never reaches other device routes", () => {
  assert.equal(centerMayAccess("PUT", `/api/devices/${DEVICE}/command-allowlist`), false);
  assert.equal(centerMayAccess("DELETE", `/api/devices/${DEVICE}`), false);
  assert.equal(centerMayAccess("POST", `/api/devices/${DEVICE}/trust`), false);
  assert.equal(centerMayAccess("PUT", `/api/devices/${DEVICE}/trust/extra`), false);
});

test("the app reaches the Terminal and Files of shared SSH servers (P1f)", () => {
  const sid = DEVICE;
  for (const [method, tail] of [["GET", "/files"], ["GET", "/files/content"], ["PUT", "/files/content"], ["POST", "/files/mkdir"],
    ["POST", "/files/move"], ["POST", "/files/delete"], ["POST", "/terminal"], ["GET", `/terminal/${sid}`],
    ["POST", `/terminal/${sid}/input`], ["POST", `/terminal/${sid}/resize`], ["DELETE", `/terminal/${sid}`]] as const) {
    assert.equal(centerMayAccess(method, `/api/ssh-targets/${TARGET}${tail}`), true, `${method} ${tail}`);
  }
  assert.equal(centerMayAccess("GET", `/api/ssh-targets/${TARGET}/terminal`), false);
  assert.equal(centerMayAccess("DELETE", `/api/ssh-targets/${TARGET}/files`), false);
});

test("the apps may revoke a device (\"Eski kaydı kaldır\"), not delete one", () => {
  assert.equal(centerMayAccess("POST", `/api/devices/${DEVICE}/revoke`), true);
  assert.equal(centerMayAccess("DELETE", `/api/devices/${DEVICE}`), false);
});

test("the apps read and decide AI device-removal proposals", () => {
  assert.equal(centerMayAccess("GET", "/api/device-removals"), true);
  assert.equal(centerMayAccess("GET", `/api/device-removals/${DEVICE}`), true);
  assert.equal(centerMayAccess("POST", `/api/device-removals/${DEVICE}/approve`), true);
  assert.equal(centerMayAccess("POST", `/api/device-removals/${DEVICE}/reject`), true);
  assert.equal(centerMayAccess("DELETE", `/api/device-removals/${DEVICE}`), false);
});
