# WECOMMANDER: guide for directory reviewers

WECOMMANDER is a remote MCP server that lets an AI assistant work on a
person's own machines (files, logs, commands, servers). A small agent on each
machine connects out to the gateway; the AI never gets a shell account. This
guide is for the Claude connectors directory and ChatGPT apps reviewers.

## What you get

| | |
| --- | --- |
| MCP server URL | `https://wecommander.app/mcp` (Streamable HTTP) |
| Sign-in | OAuth 2.1 with PKCE; Client ID Metadata Documents and dynamic client registration |
| Account | `review@wecommander.app` (password in the submission form) |
| Demo machine | `demo-server`: a sandbox Linux container with a sample project, logs and notes under `/srv/demo`. It is reset every night at 03:00 UTC; change or delete anything. |

The account owns one workspace and sees nothing of other customers.

## Steps

1. Add `https://wecommander.app/mcp` as a custom connector / app and sign in
   with the review account.
2. On the consent page, keep **Ask me before every change** (the default) and
   choose **Allow**. The page names your client and where it returns to.
3. Ask: "Which of my machines are online?" The answer lists `demo-server`
   (`devices_list`, read-only, no approval).
4. Ask: "Find the error in /srv/demo/logs/app.log and explain it." The
   assistant reads the log (`log_query` or `fs_read`) and explains the
   `TypeError` on `GET /orders`.
5. Ask: "Add a /version endpoint to /srv/demo/projects/shop-api/src/server.js."
   The tool call returns `approval_required` with an `approval_url`. Open
   https://wecommander.app/approvals while signed in as the review account,
   approve the request, and tell the assistant to retry: the identical call
   now runs and the file changes. A denied or changed call does not run.
6. Optional: at https://wecommander.app/connections, set the connection to
   **Read only**. `tools/list` now shows only reading tools and any change is
   refused with `forbidden_by_profile`. **Disconnect** revokes the
   connection's tokens at once (the next call gets 401).

## Safety model, in short

- **Profiles per connected app.** Ask before every change (default), Read
  only, or the devices' own permissions (needs the account password and
  e-mails the admins). An AI token cannot change its own profile.
- **Approvals** are bound to the exact action and device and used once.
- **Limits per connected app and minute:** 120 tool calls, 20 high-risk calls,
  10 new approval requests; at most 25 connected apps per person.
- **On the machine:** the agent runs as a normal user inside allowed folders,
  masks secrets in output, and a safety net blocks irreversible commands
  (disk wipes, `rm -rf /`, shutdown) whatever the permissions.
- **Audit:** every tool call is logged with the connected app, client and
  profile.
- Tool annotations: every tool has `title`, `readOnlyHint`,
  `destructiveHint`, `idempotentHint` and `openWorldHint`; destructive tools
  say in their description that they may need approval.

Details: https://wecommander.app/security, privacy policy
https://wecommander.app/privacy, terms https://wecommander.app/terms.
Support: destek@wecommander.app.
