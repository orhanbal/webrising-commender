// Connected AI apps (Marketplace Sprint 2, docs/marketplace/MARKETPLACE_RELEASE_V1_PLAN.md):
// - MR-03: list, change the profile of, and disconnect the OAuth connections
//   of a workspace (/api/connections, the "Bağlı yapay zekâ uygulamaları" page);
// - MR-05: the consent page's texts in six languages and its profile choice;
// - MR-11: an e-mail when a new AI app connects, and to the admins when a
//   connection is widened to "trusted".
// Profiles themselves are enforced in mcp-call-context.ts.
import { z } from "zod";
import { db } from "./db.js";
import type { Principal } from "./auth.js";
import { verifyPassword } from "./browser-auth.js";
import type { ConnectionProfile } from "./mcp-call-context.js";

type Query = (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
const defaultQuery: Query = (text, values) => db.query(text, values as unknown[]);

/** MR-12: active AI app connections one person may have in a workspace. */
export const MAX_CONNECTIONS_PER_USER = 25;

export async function activeConnections(userId: string, organizationId: string, query: Query = defaultQuery) {
  const r = await query(
    "select count(*)::int as n from oauth_sessions where user_id=$1 and organization_id=$2 and revoked_at is null and refresh_expires_at>now()",
    [userId, organizationId]);
  return Number(r.rows[0]?.n ?? 0);
}

export const PROFILE_RANK: Record<ConnectionProfile, number> = { read_only: 0, managed: 1, trusted: 2 };

/** Widening to "trusted" (the devices' own full trust and allowlist apply) needs the account password. */
export function profileChangeNeedsPassword(from: ConnectionProfile, to: ConnectionProfile) {
  return to === "trusted" && from !== "trusted";
}

/** Owners and admins manage every connection of the workspace, others only their own. */
export function canManage(principal: Pick<Principal, "role" | "userId">, ownerUserId: string) {
  return principal.role === "owner" || principal.role === "admin" || principal.userId === ownerUserId;
}

export function redirectHost(redirectUris: unknown) {
  const first = Array.isArray(redirectUris) ? redirectUris.find((u) => typeof u === "string") : null;
  try { return first ? new URL(first).host : ""; } catch { return ""; }
}

// ---------------------------------------------------------------- consent page texts

export const CONSENT_LOCALES = ["en", "tr", "de", "pt-BR", "es", "fr"] as const;
export type ConsentLocale = (typeof CONSENT_LOCALES)[number];

/** The first supported language of an Accept-Language header (en by default). */
export function pickLocale(header: string | undefined): ConsentLocale {
  for (const part of String(header || "").split(",")) {
    const tag = part.split(";")[0]!.trim().toLowerCase();
    if (!tag) continue;
    if (tag.startsWith("pt")) return "pt-BR";
    const base = tag.split("-")[0]!;
    const found = CONSENT_LOCALES.find((l) => l === base);
    if (found) return found;
  }
  return "en";
}

type ConsentText = {
  title: string; signInTitle: string; signInText: string; email: string; password: string; signIn: string; signInFailed: string;
  asks: string; account: string; role: string; profile: string;
  managed: string; managedText: string; readOnly: string; readOnlyText: string; trusted: string; trustedText: string;
  recommended: string; trustedPassword: string; always: string; manage: string; allow: string; deny: string; wrongPassword: string;
  tooMany: string; localOnly: string;
};

/** {client}, {host}, {workspace}, {email}, {role} and {url} are filled in (HTML-escaped). */
export const CONSENT_TEXT: Record<ConsentLocale, ConsentText> = {
  en: {
    title: "Connect {client} to WECOMMANDER", signInTitle: "Sign in to WECOMMANDER",
    signInText: "Sign in with your WECOMMANDER account to connect {client}.", email: "E-mail", password: "Password",
    signIn: "Sign in and continue", signInFailed: "Sign-in failed. Check your e-mail and password.",
    asks: "<b>{client}</b> (returns to <code>{host}</code>) asks to use the devices and tools of your workspace.",
    account: "Account", role: "Role", profile: "What may {client} do?",
    managed: "Ask me before every change", managedText: "Reads run directly. Every command and file change waits for your approval, whatever a device's trust level.",
    readOnly: "Read only", readOnlyText: "Can read files, logs and server state. Can never change anything.",
    trusted: "Use each device's own AI permissions", trustedText: "Devices on full trust run commands without asking. Needs your password.",
    recommended: "recommended", trustedPassword: "Your password (for this choice)",
    always: "The safety net, root rules and folder limits of each device always apply.",
    manage: "You can change this or disconnect at any time: {url}", allow: "Allow", deny: "Deny", wrongPassword: "Wrong password. \"Use each device's own AI permissions\" needs your account password.", tooMany: "You already have {max} connected AI apps. Disconnect one at {url}, then try again.", localOnly: "Warning: {client} only returns to this computer (<code>{host}</code>). Any program can claim this name, so allow it only if you just started it yourself.",
  },
  tr: {
    title: "{client} uygulamasını WECOMMANDER'a bağla", signInTitle: "WECOMMANDER'a giriş yap",
    signInText: "{client} bağlantısı için WECOMMANDER hesabınla giriş yap.", email: "E-posta", password: "Şifre",
    signIn: "Giriş yap ve devam et", signInFailed: "Giriş başarısız. E-posta ve şifreni kontrol et.",
    asks: "<b>{client}</b> (<code>{host}</code> adresine döner) çalışma alanının cihazlarını ve araçlarını kullanmak istiyor.",
    account: "Hesap", role: "Rol", profile: "{client} neler yapabilsin?",
    managed: "Her değişiklikten önce bana sor", managedText: "Okumalar doğrudan çalışır. Her komut ve dosya değişikliği, cihazın güven seviyesi ne olursa olsun senin onayını bekler.",
    readOnly: "Yalnızca okuma", readOnlyText: "Dosyaları, logları ve sunucu durumunu okuyabilir. Hiçbir şeyi değiştiremez.",
    trusted: "Her cihazın kendi yapay zekâ yetkilerini kullan", trustedText: "Tam yetkideki cihazlarda komutlar sormadan çalışır. Şifreni ister.",
    recommended: "önerilen", trustedPassword: "Şifren (bu seçim için)",
    always: "Her cihazın güvenlik ağı, root kuralları ve klasör sınırları her zaman geçerlidir.",
    manage: "Bunu istediğin zaman değiştirebilir ya da bağlantıyı kesebilirsin: {url}", allow: "İzin ver", deny: "Reddet", wrongPassword: "Şifre yanlış. \"Her cihazın kendi yapay zekâ yetkilerini kullan\" seçeneği hesap şifreni ister.", tooMany: "Zaten {max} bağlı yapay zekâ uygulaman var. {url} adresinden birini kes, sonra tekrar dene.", localOnly: "Uyarı: {client} yalnızca bu bilgisayara (<code>{host}</code>) geri döner. Bu adı herhangi bir program kullanabilir; yalnızca az önce kendin başlattıysan izin ver.",
  },
  de: {
    title: "{client} mit WECOMMANDER verbinden", signInTitle: "Bei WECOMMANDER anmelden",
    signInText: "Melde dich mit deinem WECOMMANDER-Konto an, um {client} zu verbinden.", email: "E-Mail", password: "Passwort",
    signIn: "Anmelden und fortfahren", signInFailed: "Anmeldung fehlgeschlagen. Prüfe E-Mail und Passwort.",
    asks: "<b>{client}</b> (kehrt zu <code>{host}</code> zurück) möchte die Geräte und Tools deines Arbeitsbereichs nutzen.",
    account: "Konto", role: "Rolle", profile: "Was darf {client} tun?",
    managed: "Vor jeder Änderung fragen", managedText: "Lesezugriffe laufen direkt. Jeder Befehl und jede Dateiänderung wartet auf deine Freigabe, egal welche Vertrauensstufe ein Gerät hat.",
    readOnly: "Nur lesen", readOnlyText: "Kann Dateien, Logs und den Serverzustand lesen. Kann nie etwas ändern.",
    trusted: "Die KI-Berechtigungen jedes Geräts verwenden", trustedText: "Geräte mit vollem Vertrauen führen Befehle ohne Rückfrage aus. Erfordert dein Passwort.",
    recommended: "empfohlen", trustedPassword: "Dein Passwort (für diese Auswahl)",
    always: "Sicherheitsnetz, Root-Regeln und Ordnergrenzen jedes Geräts gelten immer.",
    manage: "Du kannst das jederzeit ändern oder die Verbindung trennen: {url}", allow: "Erlauben", deny: "Ablehnen", wrongPassword: "Falsches Passwort. „Die KI-Berechtigungen jedes Geräts verwenden“ erfordert dein Kontopasswort.", tooMany: "Du hast bereits {max} verbundene KI-Apps. Trenne eine unter {url} und versuche es erneut.", localOnly: "Achtung: {client} leitet nur auf diesen Computer zurück (<code>{host}</code>). Jedes Programm kann diesen Namen angeben – erlaube es nur, wenn du es gerade selbst gestartet hast.",
  },
  "pt-BR": {
    title: "Conectar {client} ao WECOMMANDER", signInTitle: "Entrar no WECOMMANDER",
    signInText: "Entre com sua conta WECOMMANDER para conectar {client}.", email: "E-mail", password: "Senha",
    signIn: "Entrar e continuar", signInFailed: "Falha ao entrar. Verifique seu e-mail e senha.",
    asks: "<b>{client}</b> (volta para <code>{host}</code>) quer usar os dispositivos e ferramentas do seu espaço de trabalho.",
    account: "Conta", role: "Função", profile: "O que {client} pode fazer?",
    managed: "Perguntar antes de cada mudança", managedText: "Leituras rodam direto. Cada comando e mudança de arquivo espera sua aprovação, qualquer que seja o nível de confiança do dispositivo.",
    readOnly: "Somente leitura", readOnlyText: "Pode ler arquivos, logs e o estado do servidor. Nunca pode mudar nada.",
    trusted: "Usar as permissões de IA de cada dispositivo", trustedText: "Dispositivos com confiança total executam comandos sem perguntar. Exige sua senha.",
    recommended: "recomendado", trustedPassword: "Sua senha (para esta escolha)",
    always: "A rede de segurança, as regras de root e os limites de pastas de cada dispositivo sempre valem.",
    manage: "Você pode mudar isso ou desconectar a qualquer momento: {url}", allow: "Permitir", deny: "Negar", wrongPassword: "Senha incorreta. \"Usar as permissões de IA de cada dispositivo\" exige a senha da sua conta.", tooMany: "Você já tem {max} apps de IA conectados. Desconecte um em {url} e tente de novo.", localOnly: "Atenção: {client} só retorna para este computador (<code>{host}</code>). Qualquer programa pode usar esse nome; permita apenas se você acabou de iniciá-lo.",
  },
  es: {
    title: "Conectar {client} a WECOMMANDER", signInTitle: "Iniciar sesión en WECOMMANDER",
    signInText: "Inicia sesión con tu cuenta de WECOMMANDER para conectar {client}.", email: "Correo", password: "Contraseña",
    signIn: "Iniciar sesión y continuar", signInFailed: "No se pudo iniciar sesión. Revisa tu correo y contraseña.",
    asks: "<b>{client}</b> (vuelve a <code>{host}</code>) quiere usar los dispositivos y herramientas de tu espacio de trabajo.",
    account: "Cuenta", role: "Rol", profile: "¿Qué puede hacer {client}?",
    managed: "Preguntarme antes de cada cambio", managedText: "Las lecturas se ejecutan directamente. Cada comando y cambio de archivo espera tu aprobación, sea cual sea el nivel de confianza del dispositivo.",
    readOnly: "Solo lectura", readOnlyText: "Puede leer archivos, logs y el estado del servidor. Nunca puede cambiar nada.",
    trusted: "Usar los permisos de IA de cada dispositivo", trustedText: "Los dispositivos con confianza total ejecutan comandos sin preguntar. Requiere tu contraseña.",
    recommended: "recomendado", trustedPassword: "Tu contraseña (para esta opción)",
    always: "La red de seguridad, las reglas de root y los límites de carpetas de cada dispositivo siempre se aplican.",
    manage: "Puedes cambiarlo o desconectar en cualquier momento: {url}", allow: "Permitir", deny: "Denegar", wrongPassword: "Contraseña incorrecta. \"Usar los permisos de IA de cada dispositivo\" requiere la contraseña de tu cuenta.", tooMany: "Ya tienes {max} apps de IA conectadas. Desconecta una en {url} y vuelve a intentarlo.", localOnly: "Atención: {client} solo vuelve a este equipo (<code>{host}</code>). Cualquier programa puede usar ese nombre; permítelo solo si acabas de iniciarlo tú.",
  },
  fr: {
    title: "Connecter {client} à WECOMMANDER", signInTitle: "Se connecter à WECOMMANDER",
    signInText: "Connectez-vous avec votre compte WECOMMANDER pour connecter {client}.", email: "E-mail", password: "Mot de passe",
    signIn: "Se connecter et continuer", signInFailed: "Échec de la connexion. Vérifiez votre e-mail et votre mot de passe.",
    asks: "<b>{client}</b> (revient vers <code>{host}</code>) demande à utiliser les appareils et outils de votre espace de travail.",
    account: "Compte", role: "Rôle", profile: "Que peut faire {client} ?",
    managed: "Me demander avant chaque changement", managedText: "Les lectures s'exécutent directement. Chaque commande et modification de fichier attend votre approbation, quel que soit le niveau de confiance de l'appareil.",
    readOnly: "Lecture seule", readOnlyText: "Peut lire les fichiers, les logs et l'état du serveur. Ne peut jamais rien modifier.",
    trusted: "Utiliser les autorisations IA de chaque appareil", trustedText: "Les appareils en confiance totale exécutent les commandes sans demander. Nécessite votre mot de passe.",
    recommended: "recommandé", trustedPassword: "Votre mot de passe (pour ce choix)",
    always: "Le filet de sécurité, les règles root et les limites de dossiers de chaque appareil s'appliquent toujours.",
    manage: "Vous pouvez modifier cela ou vous déconnecter à tout moment : {url}", allow: "Autoriser", deny: "Refuser", wrongPassword: "Mot de passe incorrect. « Utiliser les autorisations IA de chaque appareil » nécessite le mot de passe de votre compte.", tooMany: "Vous avez déjà {max} applications d'IA connectées. Déconnectez-en une sur {url}, puis réessayez.", localOnly: "Attention : {client} ne revient que vers cet ordinateur (<code>{host}</code>). N'importe quel programme peut utiliser ce nom ; n'autorisez que si vous venez de le lancer vous-même.",
  },
};

export function htmlEscape(value: string) {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] || c);
}

/** A text with its {placeholders} filled in; values are HTML-escaped, the text itself is trusted markup. */
export function fill(text: string, values: Record<string, string>) {
  return text.replace(/\{(\w+)\}/g, (_, key: string) => htmlEscape(values[key] ?? ""));
}

export function loginPage(locale: ConsentLocale, client: string) {
  const t = CONSENT_TEXT[locale];
  return '<h2>' + fill(t.signInTitle, {}) + '</h2><p>' + fill(t.signInText, { client }) + '</p>' +
    '<form id="signin"><label>' + t.email + '<input type="email" name="email" required autocomplete="username"></label>' +
    '<label>' + t.password + '<input type="password" name="password" required autocomplete="current-password" minlength="12"></label>' +
    '<button type="submit">' + t.signIn + '</button><p id="error" role="alert"></p></form>' +
    '<script>document.getElementById("signin").addEventListener("submit",async function(e){e.preventDefault();' +
    'const f=new FormData(e.target);const b={email:f.get("email"),password:f.get("password")};' +
    'const r=await fetch("/api/auth/login",{method:"POST",headers:{"Content-Type":"application/json"},credentials:"same-origin",body:JSON.stringify(b)});' +
    'if(r.ok){location.reload()}else{document.getElementById("error").textContent=' + JSON.stringify(t.signInFailed) + '}})</script>';
}

export function consentPage(input: {
  locale: ConsentLocale; client: string; host: string; email: string; role: string; base: string;
  hidden: Record<string, string>; error?: string; localOnly?: boolean;
}) {
  const t = CONSENT_TEXT[input.locale];
  const v = { client: input.client, host: input.host || "?", email: input.email, role: input.role, url: input.base + "/connections" };
  const option = (value: ConnectionProfile, title: string, text: string, checked: boolean, extra = "") =>
    '<label class="opt"><input type="radio" name="profile" value="' + value + '"' + (checked ? " checked" : "") + '>' +
    '<span><b>' + title + extra + '</b><br><small>' + text + '</small></span></label>';
  return '<h2>' + fill(t.title, v) + '</h2>' +
    '<p>' + fill(t.asks, v) + '</p>' +
    (input.localOnly ? '<p role="note" class="err">' + fill(t.localOnly, v) + '</p>' : '') +
    '<p><small>' + t.account + ': <b>' + htmlEscape(input.email) + '</b> · ' + t.role + ': <b>' + htmlEscape(input.role) + '</b></small></p>' +
    (input.error ? '<p role="alert" class="err">' + htmlEscape(input.error) + '</p>' : '') +
    '<form method="post" action="/oauth/authorize">' +
    Object.entries(input.hidden).map(([name, value]) => '<input type="hidden" name="' + name + '" value="' + htmlEscape(value) + '">').join("") +
    '<fieldset><legend>' + fill(t.profile, v) + '</legend>' +
    option("managed", t.managed, t.managedText, true, ' <small>(' + t.recommended + ')</small>') +
    option("read_only", t.readOnly, t.readOnlyText, false) +
    option("trusted", t.trusted, t.trustedText, false) +
    '<label class="pw">' + t.trustedPassword + '<input type="password" name="current_password" autocomplete="current-password" maxlength="256"></label>' +
    '</fieldset>' +
    '<p><small>' + t.always + '</small></p>' +
    '<button type="submit" name="decision" value="allow">' + t.allow + '</button>' +
    '<button type="submit" name="decision" value="deny" class="secondary">' + t.deny + '</button></form>' +
    '<p><small>' + fill(t.manage, v) + '</small></p>';
}

// ---------------------------------------------------------------- consent decision

/** Checks the profile chosen on the consent page; "trusted" needs the account password. */
export async function consentProfile(input: { profile?: string | undefined; password?: string | undefined; userId: string }, query: Query = defaultQuery):
  Promise<{ ok: true; profile: ConnectionProfile } | { ok: false; error: "invalid_profile" | "reauthentication_failed" }> {
  const profile = (input.profile || "managed") as ConnectionProfile;
  if (!Object.hasOwn(PROFILE_RANK, profile)) return { ok: false, error: "invalid_profile" };
  if (profile === "trusted") {
    const me = await query("select password_hash from users where id=$1 and disabled_at is null", [input.userId]);
    if (!input.password || !me.rows[0] || !(await verifyPassword(input.password, me.rows[0].password_hash))) {
      return { ok: false, error: "reauthentication_failed" };
    }
  }
  return { ok: true, profile };
}

// ---------------------------------------------------------------- e-mails

const PROFILE_NAMES: Record<ConnectionProfile, string> = {
  read_only: "read only / yalnızca okuma",
  managed: "ask before every change / her değişiklikten önce sor",
  trusted: "device permissions / cihazların kendi yetkileri",
};

async function mail(to: string, subject: string, text: string) {
  // Loaded on use: mail.ts reads the server configuration.
  const { enqueueMail, mailConfigured } = await import("./mail.js");
  if (mailConfigured()) await enqueueMail({ to, subject: subject.slice(0, 160), text });
}

/** MR-11: the person who connected an AI app hears about it, with the way to disconnect. */
export async function notifyNewConnection(input: { userId: string; client: string; profile: ConnectionProfile }, query: Query = defaultQuery) {
  const user = await query("select email from users where id=$1 and disabled_at is null and email_verified_at is not null", [input.userId]);
  const email = user.rows[0]?.email;
  if (!email) return false;
  const base = String(process.env.PUBLIC_BASE_URL || "https://wecommander.app").replace(/\/+$/, "");
  await mail(email, `WECOMMANDER: ${input.client} connected / ${input.client} bağlandı`,
    `${input.client} was connected to your WECOMMANDER workspace.\nProfile: ${PROFILE_NAMES[input.profile]}\n\n` +
    `If this was not you, disconnect it now: ${base}/connections\n\n` +
    `${input.client} WECOMMANDER çalışma alanına bağlandı. Sen değilsen bağlantıyı hemen kes: ${base}/connections\n`);
  return true;
}

/** A connection widened to "trusted": the workspace admins and owners are told. */
export async function notifyTrustedConnection(input: { organizationId: string; client: string; changedBy: string }, query: Query = defaultQuery) {
  const recipients = await query(
    `select u.email from organization_members m join users u on u.id=m.user_id
      where m.organization_id=$1 and m.role in ('admin','owner') and u.disabled_at is null and u.email_verified_at is not null
      order by m.role desc, u.email limit 10`, [input.organizationId]);
  const base = String(process.env.PUBLIC_BASE_URL || "https://wecommander.app").replace(/\/+$/, "");
  for (const { email } of recipients.rows) {
    await mail(email, `WECOMMANDER security notice: ${input.client} uses device permissions`,
      `${input.changedBy} set the AI app "${input.client}" to use each device's own AI permissions: devices on full trust run its commands without asking.\n\n` +
      `Review or disconnect: ${base}/connections\n\n` +
      `${input.changedBy}, "${input.client}" bağlantısını cihazların kendi yetkilerine aldı: tam yetkideki cihazlarda komutları sormadan çalışır. Gözden geçir: ${base}/connections\n`);
  }
  return recipients.rows.length;
}

// ---------------------------------------------------------------- /api/connections

async function audit(query: Query, principal: Principal, tool: string, outcome: string, detail: unknown) {
  await query("insert into audit_logs(organization_id,actor,device_id,tool,risk,outcome,detail) values($1,$2,null,$3,'high',$4,$5)",
    [principal.organizationId, principal.actor, tool, outcome, JSON.stringify(detail).slice(0, 2000)]);
}

async function list(principal: Principal, query: Query) {
  const all = principal.role === "owner" || principal.role === "admin";
  const rows = await query(
    `select s.id,s.profile,s.created_at,s.last_used_at,s.user_id,u.email,c.client_name,c.client_kind,c.redirect_uris
       from oauth_sessions s join oauth_clients c on c.client_id=s.client_id join users u on u.id=s.user_id
      where s.organization_id=$1 and s.revoked_at is null and s.refresh_expires_at>now() and ($2::boolean or s.user_id=$3)
      order by coalesce(s.last_used_at,s.created_at) desc limit 200`, [principal.organizationId, all, principal.userId ?? null]);
  return rows.rows.map((r) => ({
    id: r.id, client: r.client_name, kind: r.client_kind ?? "other", host: redirectHost(r.redirect_uris),
    user: r.email, mine: r.user_id === principal.userId, profile: r.profile as ConnectionProfile,
    createdAt: r.created_at, lastUsedAt: r.last_used_at,
  }));
}

const profileSchema = z.object({ profile: z.enum(["read_only", "managed", "trusted"]), currentPassword: z.string().max(256).optional() });

/**
 * Routes under /api/connections. Browser sessions only (the caller checked CSRF):
 * an AI app's own OAuth token never reaches /api, and API tokens may not widen it.
 */
export async function connectionsRoute(method: string, url: URL, readBody: () => Promise<unknown>, principal: Principal, query: Query = defaultQuery):
  Promise<{ status: number; body: unknown } | null> {
  if (principal.authKind !== "session" || !principal.userId) return { status: 403, body: { error: "browser_session_required" } };
  if (method === "GET" && url.pathname === "/api/connections") return { status: 200, body: { items: await list(principal, query) } };
  const match = url.pathname.match(/^\/api\/connections\/([0-9a-f-]{36})\/(profile|revoke)$/i);
  if (method !== "POST" || !match) return null;
  const found = await query(
    `select s.id,s.user_id,s.profile,c.client_name from oauth_sessions s join oauth_clients c on c.client_id=s.client_id
      where s.id=$1 and s.organization_id=$2 and s.revoked_at is null`, [match[1], principal.organizationId]);
  const row = found.rows[0];
  if (!row || !canManage(principal, row.user_id)) return { status: 404, body: { error: "connection_not_found" } };
  if (match[2] === "revoke") {
    await query("update oauth_sessions set revoked_at=now() where id=$1 and revoked_at is null", [row.id]);
    await audit(query, principal, "connection.revoke", "success", { connection: row.id, client: row.client_name });
    return { status: 200, body: { ok: true } };
  }
  const parsed = profileSchema.safeParse(await readBody());
  if (!parsed.success) return { status: 400, body: { error: "invalid_profile" } };
  const to = parsed.data.profile;
  const from = row.profile as ConnectionProfile;
  if (profileChangeNeedsPassword(from, to)) {
    const me = await query("select password_hash from users where id=$1 and disabled_at is null", [principal.userId]);
    if (!parsed.data.currentPassword || !me.rows[0] || !(await verifyPassword(parsed.data.currentPassword, me.rows[0].password_hash))) {
      await audit(query, principal, "connection.profile", "denied", { connection: row.id, from, to, reason: "reauthentication_failed" });
      return { status: 403, body: { error: "reauthentication_failed" } };
    }
  }
  await query("update oauth_sessions set profile=$2 where id=$1", [row.id, to]);
  await audit(query, principal, "connection.profile", "success", { connection: row.id, client: row.client_name, from, to });
  if (to === "trusted" && from !== "trusted") {
    notifyTrustedConnection({ organizationId: principal.organizationId, client: row.client_name, changedBy: principal.email || principal.actor }, query)
      .catch(() => undefined);
  }
  return { status: 200, body: { ok: true, profile: to } };
}
