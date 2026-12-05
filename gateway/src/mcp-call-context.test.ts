import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ||= "postgres://commender:unit-test@localhost:5432/commender";
process.env.CONTROL_API_KEY ??= "unit-test-control-key-0123456789-0123456789";
process.env.APPROVAL_SIGNING_SECRET ??= "unit-test-approval-secret-0123456789-01234";
const c = await import("./mcp-call-context.js");
const { listedTools, allowedReadOnly, MANAGED_NOTE } = await import("./mcp.js");

import type { Principal } from "./auth.js";

const oauth = (profile?: "read_only" | "managed" | "trusted"): Principal => ({
  organizationId: "o", actor: "user:u", role: "operator", global: false, authKind: "oauth",
  oauthSessionId: "s1", oauthClientKind: "claude", ...(profile ? { connectionProfile: profile } : {}),
});

test("only OAuth connections get a profile; other credentials keep the devices' rules", () => {
  assert.equal(c.profileOf(oauth("read_only")), "read_only");
  assert.equal(c.profileOf(oauth()), "managed");
  assert.equal(c.profileOf({ organizationId: "o", actor: "token:t", role: "owner", global: false, authKind: "token" } as never), "trusted");
  assert.equal(c.profileOf({ organizationId: "o", actor: "user:u", role: "owner", global: false, authKind: "session", sessionId: "b" } as never), "trusted");
});

test("the call context names the connection for the audit log and the rate limits", () => {
  const ctx = c.contextFor(oauth("managed"));
  assert.equal(ctx.key, "oauth:s1");
  assert.equal(ctx.via, "oauth:s1:claude:managed");
  const token = c.contextFor({ organizationId: "o", actor: "token:t", role: "owner", global: false, authKind: "token" } as never);
  assert.equal(token.via, null);
  assert.equal(token.key, "token:token:t:");
  assert.equal(ctx.limited, true);
  assert.equal(token.limited, false);
});

test("API tokens, the control key and browser sessions are not rate limited", () => {
  c.resetLimits();
  const token = c.contextFor({ organizationId: "o", actor: "token:t", role: "owner", global: true, authKind: "token" } as never);
  for (let i = 0; i < 500; i++) assert.equal(c.takeCallBudget(token, true), null);
});

test("120 calls and 20 high-risk calls a minute per key", () => {
  c.resetLimits();
  const ctx = c.contextFor(oauth("trusted"));
  for (let i = 0; i < 120; i++) assert.equal(c.takeCallBudget(ctx, false), null);
  const limited = c.takeCallBudget(ctx, false);
  assert.ok(limited instanceof c.RateLimited);
  assert.equal(limited.kind, "calls");
  assert.ok(limited.retryAfterSeconds > 0);
  c.resetLimits();
  for (let i = 0; i < 20; i++) assert.equal(c.takeCallBudget(ctx, true), null);
  assert.equal(c.takeCallBudget(ctx, true)?.kind, "high_risk");
  // Another connection has its own budget.
  assert.equal(c.takeCallBudget({ ...ctx, key: "oauth:s2" }, true), null);
});

test("approval budget: 10 a minute inside an MCP call, unlimited outside", async () => {
  c.resetLimits();
  for (let i = 0; i < 50; i++) c.takeApprovalBudget();
  await c.runInCallContext(c.contextFor(oauth("managed")), async () => {
    for (let i = 0; i < 10; i++) c.takeApprovalBudget();
    assert.throws(() => c.takeApprovalBudget(), (e: unknown) => e instanceof c.RateLimited && e.kind === "approvals");
    assert.equal(c.managedCall(), true);
  });
  assert.equal(c.managedCall(), false);
});

test("a read-only connection lists only read tools and the controls of its own searches", () => {
  const all = listedTools("trusted");
  const readOnly = listedTools("read_only");
  assert.ok(readOnly.length > 10 && readOnly.length < all.length);
  assert.ok(readOnly.every((t) => t.annotations.readOnlyHint || ["stop_search", "pause_search", "resume_search"].includes(t.name)));
  assert.ok(!readOnly.some((t) => t.name === "terminal_resize"), "MSAG-22 F-9: no terminal control in read-only");
  for (const name of ["process_exec", "fs_write", "fs_delete", "edit_block", "scheduled_task_create", "docker_container_action"]) {
    assert.equal(allowedReadOnly(name), false, name);
  }
  for (const name of ["fs_read", "fs_list", "devices_list", "targets_list", "scheduled_tasks_list"]) assert.equal(allowedReadOnly(name), true, name);
  assert.equal(allowedReadOnly("no_such_tool"), false);
});

test("the AI is told what happened and what to do", () => {
  const limited = c.rateLimitedResult(new c.RateLimited("approvals", 42));
  assert.equal(limited.error, "rate_limited");
  assert.equal(limited.retry_after_seconds, 42);
  assert.match(limited.message, /10 new approval requests per minute/);
  assert.match(c.forbiddenByProfileResult("fs_write").message, /read-only/);
});

test("MR-06 in a managed connection every change tool says the first call asks for approval", () => {
  for (const tool of listedTools("managed")) {
    const change = !allowedReadOnly(tool.name);
    assert.equal(tool.description.endsWith(MANAGED_NOTE), change, tool.name);
  }
  assert.ok(listedTools("trusted").every((tool) => !tool.description.includes(MANAGED_NOTE)));
  // Destructive tools also say it for every connection (approval, or full trust).
  for (const tool of listedTools("trusted").filter((t) => t.annotations.destructiveHint && !["fs_write", "fs_move", "fs_replace", "fs_undo", "write_file", "move_file", "edit_block", "xlsx_write_cells"].includes(t.name))) {
    assert.match(tool.description, /approv/i, tool.name);
  }
});
