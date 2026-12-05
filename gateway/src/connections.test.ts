import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ||= "postgres://commender:unit-test@localhost:5432/commender";
const c = await import("./connections.js");

test("the consent page speaks the browser's language, English by default", () => {
  assert.equal(c.pickLocale("tr-TR,tr;q=0.9,en;q=0.8"), "tr");
  assert.equal(c.pickLocale("pt-PT,pt;q=0.9"), "pt-BR");
  assert.equal(c.pickLocale("ja,de;q=0.5"), "de");
  assert.equal(c.pickLocale(undefined), "en");
  assert.equal(c.pickLocale("*"), "en");
  for (const locale of c.CONSENT_LOCALES) {
    const t = c.CONSENT_TEXT[locale];
    for (const [key, value] of Object.entries(t)) assert.ok(value.trim(), `${locale}.${key}`);
    assert.ok(t.title.includes("{client}") && t.manage.includes("{url}"), locale);
  }
});

test("client-supplied names cannot inject markup into the consent or sign-in page", () => {
  const evil = '<img src=x onerror=alert(1)>"';
  const page = c.consentPage({ locale: "en", client: evil, host: "evil.example", email: "a@b.c", role: "owner", base: "https://w.app",
    hidden: { state: '"><script>alert(1)</script>' } });
  assert.ok(!page.includes("<img src=x") && !page.includes("<script>alert"), page);
  assert.ok(page.includes("&lt;img src=x onerror=alert(1)&gt;&quot;"));
  assert.match(page, /name="profile" value="managed" checked/);
  assert.ok(!c.loginPage("en", evil).includes("<img src=x"));
});

test("profile rules: only widening to trusted needs the password; members manage only their own", () => {
  assert.equal(c.profileChangeNeedsPassword("managed", "trusted"), true);
  assert.equal(c.profileChangeNeedsPassword("read_only", "trusted"), true);
  assert.equal(c.profileChangeNeedsPassword("trusted", "managed"), false);
  assert.equal(c.profileChangeNeedsPassword("read_only", "managed"), false);
  assert.equal(c.canManage({ role: "operator", userId: "u1" }, "u1"), true);
  assert.equal(c.canManage({ role: "operator", userId: "u1" }, "u2"), false);
  assert.equal(c.canManage({ role: "admin", userId: "u1" }, "u2"), true);
  assert.equal(c.redirectHost(["https://claude.ai/api/mcp/auth_callback"]), "claude.ai");
  assert.equal(c.redirectHost("nope"), "");
});

test("trusted on the consent page needs the right password; other profiles do not", async () => {
  const { hashPassword } = await import("./browser-auth.js");
  const hash = await hashPassword("correct-password-123");
  const query = async () => ({ rows: [{ password_hash: hash }] });
  assert.deepEqual(await c.consentProfile({ userId: "u", profile: "read_only" }, query), { ok: true, profile: "read_only" });
  assert.deepEqual(await c.consentProfile({ userId: "u" }, query), { ok: true, profile: "managed" });
  assert.deepEqual(await c.consentProfile({ userId: "u", profile: "trusted" }, query), { ok: false, error: "reauthentication_failed" });
  assert.deepEqual(await c.consentProfile({ userId: "u", profile: "trusted", password: "wrong" }, query), { ok: false, error: "reauthentication_failed" });
  assert.deepEqual(await c.consentProfile({ userId: "u", profile: "trusted", password: "correct-password-123" }, query), { ok: true, profile: "trusted" });
  assert.deepEqual(await c.consentProfile({ userId: "u", profile: "root" }, query), { ok: false, error: "invalid_profile" });
  assert.deepEqual(await c.consentProfile({ userId: "u", profile: "toString" }, query), { ok: false, error: "invalid_profile" });
});
