import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
process.env.CONTROL_API_KEY ||= "x".repeat(32);
process.env.APPROVAL_SIGNING_SECRET ||= "y".repeat(32);
const push = await import("./push.js");
const { centerMayAccess } = await import("./center-link.js");

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const account = {
  project_id: "wecommander-test",
  client_email: "push@wecommander-test.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};

type Call = { url: string; init: RequestInit };

function deps(rows: Array<{ center_id: string; provider: "fcm" | "apns"; token: string }>, answers: Array<() => Response>) {
  const calls: Call[] = [];
  const queries: Array<{ text: string; values: unknown[] | undefined }> = [];
  const now = Date.parse("2026-12-09T12:00:00Z");
  return {
    calls,
    queries,
    deps: {
      query: async (text: string, values?: unknown[]) => {
        queries.push({ text, values });
        return { rows: (text.includes("from center_push_tokens t") ? rows : []) as never[], rowCount: 0 };
      },
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        const next = answers.shift();
        return next ? next() : new Response("{}", { status: 200 });
      }) as typeof fetch,
      now: () => now,
      serviceAccount: () => account,
    },
  };
}

test("a push carries only the approval id and expiry, never the operation", async () => {
  push.resetPushCache();
  const { calls, deps: d } = deps(
    [{ center_id: "c1", provider: "fcm", token: "phone-token-aaaaaaaaaaaaaaaaaaaaaa" }],
    [() => Response.json({ access_token: "access-1", expires_in: 3600 }), () => Response.json({ name: "m1" })],
  );
  const sent = await push.pushApproval("org", { type: "approval", id: "req-1", expiresAt: "2026-12-09T12:10:00Z" }, d);
  assert.equal(sent, 1);
  assert.equal(calls.length, 2);

  // The service account signs a JWT for the FCM scope.
  const form = new URLSearchParams(String(calls[0]!.init.body));
  const [header, claims, signature] = form.get("assertion")!.split(".");
  const payload = JSON.parse(Buffer.from(claims!, "base64url").toString());
  assert.equal(payload.scope, "https://www.googleapis.com/auth/firebase.messaging");
  assert.equal(payload.iss, account.client_email);
  assert.ok(crypto.verify("RSA-SHA256", Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature!, "base64url")));

  assert.equal(calls[1]!.url, "https://fcm.googleapis.com/v1/projects/wecommander-test/messages:send");
  assert.equal((calls[1]!.init.headers as Record<string, string>).authorization, "Bearer access-1");
  const body = JSON.parse(String(calls[1]!.init.body));
  assert.deepEqual(body, {
    message: {
      token: "phone-token-aaaaaaaaaaaaaaaaaaaaaa",
      data: { type: "approval", id: "req-1", expiresAt: "2026-12-09T12:10:00Z" },
      android: { priority: "HIGH", ttl: "600s", collapse_key: "req-1" },
    },
  });
});

test("the access token is reused and a removed app's token is forgotten", async () => {
  push.resetPushCache();
  const { calls, queries, deps: d } = deps(
    [{ center_id: "c1", provider: "fcm", token: "gone-token-aaaaaaaaaaaaaaaaaaaaaaa" }],
    [
      () => Response.json({ access_token: "access-2", expires_in: 3600 }),
      () => new Response(JSON.stringify({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }), { status: 404 }),
      () => Response.json({ name: "m2" }),
    ],
  );
  assert.equal(await push.pushApproval("org", { type: "approval_decided", id: "req-2", status: "approved" }, d), 0);
  assert.ok(queries.some((q) => q.text.startsWith("delete from center_push_tokens where center_id=$1 and token=$2")));
  await push.pushApproval("org", { type: "approval_decided", id: "req-2", status: "approved" }, d);
  assert.equal(calls.filter((c) => c.url.includes("oauth2")).length, 1);
});

test("without a service account, or for an APNs token, nothing is sent", async () => {
  push.resetPushCache();
  const { calls, deps: d } = deps([{ center_id: "c1", provider: "apns", token: "apns-token-aaaaaaaaaaaaaaaaaaaaaa" }], []);
  assert.equal(await push.pushApproval("org", { type: "approval", id: "r", expiresAt: "2026-12-09T12:10:00Z" }, d), 0);
  assert.equal(await push.pushApproval("org", { type: "approval", id: "r", expiresAt: "2026-12-09T12:10:00Z" }, { ...d, serviceAccount: () => null }), 0);
  assert.equal(calls.length, 0);
});

test("a failing push service never throws to the caller", async () => {
  push.resetPushCache();
  const { deps: d } = deps(
    [{ center_id: "c1", provider: "fcm", token: "phone-token-aaaaaaaaaaaaaaaaaaaaaa" }],
    [() => { throw new Error("network down"); }],
  );
  assert.equal(await push.pushApproval("org", { type: "approval", id: "r", expiresAt: "2026-12-09T12:10:00Z" }, d), 0);
});

test("recipients are limited to admins, owners and a shared server's owner", async () => {
  push.resetPushCache();
  const { queries, deps: d } = deps([], []);
  await push.pushApproval("org-1", { type: "approval", id: "req-9", expiresAt: "2026-12-09T12:10:00Z" }, d);
  const q = queries.find((x) => x.text.includes("from center_push_tokens t"))!;
  assert.match(q.text, /role in \('admin','owner'\)/);
  assert.match(q.text, /c\.revoked_at is null/);
  assert.match(q.text, /owner\.user_id is null or owner\.user_id=c\.user_id/);
  assert.deepEqual(q.values, ["org-1", "req-9"]);
});

test("push tokens and the service account are validated", () => {
  assert.ok(push.validPushToken("dGVzdA:APA91b" + "x".repeat(40)));
  assert.ok(!push.validPushToken("short"));
  assert.ok(!push.validPushToken("has space " + "x".repeat(30)));
  assert.equal(push.readServiceAccount(""), null);
  assert.equal(push.readServiceAccount("{not json"), null);
  assert.equal(push.readServiceAccount(JSON.stringify(account))?.project_id, "wecommander-test");
  assert.equal(push.readServiceAccount(Buffer.from(JSON.stringify(account)).toString("base64"))?.client_email, account.client_email);
  // As pasted from the downloaded file: pretty-printed over many lines.
  assert.equal(push.readServiceAccount(JSON.stringify(account, null, 2))?.project_id, "wecommander-test");
  assert.equal(push.pushStatus(""), "Phone push: off (FCM_SERVICE_ACCOUNT not set)");
  assert.equal(push.pushStatus(JSON.stringify(account)), "Phone push: FCM on for project wecommander-test");
  assert.match(push.pushStatus("{broken"), /is set but is not a service account/);
  assert.ok(!push.pushStatus(JSON.stringify(account)).includes("PRIVATE KEY"));
});

test("a center token may register and forget its push token only", () => {
  assert.ok(centerMayAccess("PUT", "/api/center/push"));
  assert.ok(centerMayAccess("DELETE", "/api/center/push"));
  assert.ok(!centerMayAccess("GET", "/api/center/push"));
  assert.ok(centerMayAccess("POST", "/api/center/push/test"));
});

test("a failed send is named by FCM's error code, never the token", () => {
  assert.equal(push.fcmErrorCode(JSON.stringify({
    error: { status: "NOT_FOUND", details: [{ "@type": "x", errorCode: "UNREGISTERED" }] },
  })), "UNREGISTERED");
  assert.equal(push.fcmErrorCode(JSON.stringify({ error: { status: "PERMISSION_DENIED" } })), "PERMISSION_DENIED");
  assert.equal(push.fcmErrorCode("<html>token abc</html>"), "UNKNOWN");
});

test("the phone's test notification says why it could not be sent", async () => {
  const { deps: d } = deps([], []);
  assert.equal(await push.pushTest("c1", d), "no_token");
  assert.equal(await push.pushTest("c1", { ...d, serviceAccount: () => null }), "push_off");
});
