// Country and language of a person, for the platform console's user list.
//
// The country is the two-letter code Cloudflare adds to each request
// (CF-IPCountry) when the site is behind it. No IP address is stored, only
// the code: the country at sign-up and the country of the latest sign-in.
// The header is read only when the gateway trusts its proxy headers
// (TRUST_PROXY_HEADERS), since anyone can send it to an open origin.
//
// The language is the first language of the browser or app (Accept-Language).

import type { IncomingMessage } from "node:http";

type Query = { query: (sql: string, params: unknown[]) => Promise<unknown> };

function header(req: IncomingMessage, name: string): string {
  const value = req.headers[name];
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

/** ISO 3166-1 alpha-2 code from CF-IPCountry; null for unknown (XX) or Tor (T1). */
export function requestCountry(req: IncomingMessage, trustProxyHeaders: boolean): string | null {
  if (!trustProxyHeaders) return null;
  const code = header(req, "cf-ipcountry").toUpperCase();
  if (!/^[A-Z]{2}$/.test(code) || code === "XX") return null;
  return code;
}

/** Primary language subtag of the first Accept-Language entry, e.g. "tr". */
export function requestLanguage(req: IncomingMessage): string | null {
  const first = header(req, "accept-language").split(",")[0]?.split(";")[0]?.trim() ?? "";
  const primary = first.split("-")[0]?.toLowerCase() ?? "";
  return /^[a-z]{2,3}$/.test(primary) ? primary : null;
}

/** Records a sign-in (or the sign-up that signs the person in). */
export async function noteSignIn(db: Query, userId: string, req: IncomingMessage, trustProxyHeaders: boolean) {
  const country = requestCountry(req, trustProxyHeaders);
  const language = requestLanguage(req);
  await db.query(
    `update users set last_login_at=now(),
       last_country=coalesce($2,last_country),
       signup_country=coalesce(signup_country,$2),
       language=coalesce($3,language)
     where id=$1`,
    [userId, country, language],
  );
}
