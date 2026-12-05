import { readFileSync } from "node:fs";
import { db, migrate } from "./db.js";
import { hashPassword, normalizeEmail } from "./browser-auth.js";
import { randomToken, sha256 } from "./crypto-utils.js";

/**
 * Marketplace review account (MR-09). Run inside the gateway container:
 *
 *   printf '%s' "$REVIEW_PASSWORD" | node dist/review-account.js review@wecommander.app
 *
 * Creates (or, on a re-run, re-passwords) the reviewer: a normal user who
 * owns one workspace, "WECOMMANDER Review", and nothing else. It is never a
 * platform administrator, so it sees no other tenant. Prints a single-use
 * pairing code (10 minutes) for the demo device container.
 */
export const REVIEW_WORKSPACE = "WECOMMANDER Review";

async function main() {
  const email = normalizeEmail(process.argv[2] || "");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320) {
    throw new Error("Provide the review account email as the sole command argument");
  }
  if (process.stdin.isTTY) throw new Error("Pipe a password through stdin; interactive terminal input is not supported");
  const password = readFileSync(0, "utf8").replace(/\r?\n$/, "");
  if (password.length < 16 || password.length > 256) throw new Error("Password must be 16–256 characters");
  const hash = await hashPassword(password);
  await migrate();
  const client = await db.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(hashtext('wecommander:review-account'))");
    let userId: string;
    const existing = await client.query<{ id: string }>("select id from users where lower(email)=lower($1)", [email]);
    if (existing.rows[0]) {
      userId = existing.rows[0].id;
      // Only the dedicated reviewer may be re-passworded: one membership, the review workspace, no admin rights.
      const memberships = await client.query<{ name: string }>(
        "select o.name from organization_members m join organizations o on o.id=m.organization_id where m.user_id=$1", [userId]);
      const admin = await client.query("select 1 from platform_administrators where user_id=$1 and revoked_at is null", [userId]);
      if (admin.rowCount || memberships.rows.length !== 1 || memberships.rows[0]!.name !== REVIEW_WORKSPACE) {
        throw new Error("That user is not the dedicated review account; refusing to change it");
      }
      await client.query("update users set password_hash=$2, disabled_at=null where id=$1", [userId, hash]);
    } else {
      userId = (await client.query<{ id: string }>(
        "insert into users(email,password_hash,email_verified_at) values($1,$2,now()) returning id", [email, hash])).rows[0]!.id;
      const org = (await client.query<{ id: string }>("insert into organizations(name) values($1) returning id", [REVIEW_WORKSPACE])).rows[0]!.id;
      await client.query("insert into organization_members(organization_id,user_id,role) values($1,$2,'owner')", [org, userId]);
    }
    const org = (await client.query<{ organization_id: string }>(
      "select organization_id from organization_members where user_id=$1", [userId])).rows[0]!.organization_id;
    const code = randomToken(24);
    await client.query("insert into pairing_codes(organization_id,code_hash,expires_at) values($1,$2,now()+interval '10 minutes')", [org, sha256(code)]);
    await client.query("commit");
    process.stdout.write(
      `Review account ready: ${email} (workspace "${REVIEW_WORKSPACE}").\n` +
      `Demo device pairing code (single use, 10 minutes): ${code}\n`);
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally { client.release(); }
}
main().catch(error => { process.stderr.write(String(error instanceof Error ? error.message : error) + "\n"); process.exitCode = 1; }).finally(() => db.end());
