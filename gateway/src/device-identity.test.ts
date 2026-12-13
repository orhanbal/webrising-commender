import test from "node:test";
import assert from "node:assert/strict";
import { parseMachineKey, supersededBy, SUPERSEDED_OFFLINE_MS } from "./device-identity.js";

const now = Date.parse("2026-12-13T12:00:00Z");
const day = 24 * 60 * 60_000;
const key = (c: string) => c.repeat(64);

test("machine key: 64 hex characters, lowercased; anything else is ignored", () => {
  assert.equal(parseMachineKey(key("a")), key("a"));
  assert.equal(parseMachineKey(" " + key("A") + " "), key("a"));
  assert.equal(parseMachineKey(key("g")), null);
  assert.equal(parseMachineKey("abc"), null);
  assert.equal(parseMachineKey(undefined), null);
  assert.equal(parseMachineKey(42), null);
});

const old = {
  id: "old", hostname: "ORHAN-PC", platform: "windows",
  created_at: new Date(now - 30 * day), last_seen_at: new Date(now - 3 * day), revoked_at: null, machine_key: null,
};
const fresh = {
  id: "new", hostname: "orhan-pc", platform: "windows",
  created_at: new Date(now - 2 * day), last_seen_at: new Date(now), revoked_at: null, machine_key: key("b"),
};

test("supersededBy: an old offline record with a newer twin (host name and platform) points at it", () => {
  const map = supersededBy([fresh, old], new Set(["new"]), now);
  assert.equal(map.get("old"), "new");
  assert.equal(map.has("new"), false, "the newer record is never superseded by the older one");
});

test("supersededBy: never for an online, recently seen, revoked or different machine", () => {
  assert.equal(supersededBy([fresh, old], new Set(["new", "old"]), now).size, 0, "online");
  const recent = { ...old, last_seen_at: new Date(now - SUPERSEDED_OFFLINE_MS + 60_000) };
  assert.equal(supersededBy([fresh, recent], new Set(), now).size, 0, "offline less than a day");
  assert.equal(supersededBy([fresh, { ...old, revoked_at: new Date() }], new Set(), now).size, 0, "revoked");
  assert.equal(supersededBy([{ ...fresh, revoked_at: new Date() }, old], new Set(), now).size, 0, "newer one revoked");
  assert.equal(supersededBy([{ ...fresh, platform: "linux" }, old], new Set(), now).size, 0, "other platform");
  assert.equal(supersededBy([{ ...fresh, hostname: "other" }, old], new Set(), now).size, 0, "other host");
  assert.equal(supersededBy([fresh, { ...old, machine_key: key("c") }], new Set(), now).size, 0,
    "both keys known and different: two machines");
  assert.equal(supersededBy([fresh, { ...old, machine_key: key("b") }], new Set(), now).get("old"), "new", "same key");
  assert.equal(supersededBy([{ ...fresh, hostname: "" }, { ...old, hostname: "" }], new Set(), now).size, 0, "no host name");
});

test("supersededBy: the newest twin wins; a never-seen record counts from its enrollment", () => {
  const newest = { ...fresh, id: "newest", created_at: new Date(now - day) };
  assert.equal(supersededBy([fresh, newest, old], new Set(), now).get("old"), "newest");
  const neverSeen = { ...old, last_seen_at: null };
  assert.equal(supersededBy([fresh, neverSeen], new Set(), now).get("old"), "new");
});
