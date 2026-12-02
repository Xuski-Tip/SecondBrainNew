// Вход в Google от имени сервисного аккаунта: подписываем заявку его ключом и меняем её на токен доступа.

export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";

type Account = { client_email: string; private_key: string };

const b64url = (input: string | Uint8Array) =>
  btoa(typeof input === "string" ? input : String.fromCharCode(...input))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Адрес сервисного аккаунта. Он не секрет: его вписывают в участники диска. null — ключ не задан или испорчен.
export function serviceAccountEmail(keyJson: string): string | null {
  try {
    const email = (JSON.parse(keyJson) as Partial<Account>).client_email;
    return typeof email === "string" && email.includes("@") ? email : null;
  } catch {
    return null;
  }
}

const cache = new Map<string, { token: string; until: number }>();

// Токен живёт час; держим его в памяти и берём новый за пять минут до конца.
export async function serviceAccountToken(keyJson: string, scope: string): Promise<string> {
  const cached = cache.get(scope);
  if (cached && cached.until > Date.now()) return cached.token;

  const account = JSON.parse(keyJson) as Account;
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({
    iss: account.client_email,
    scope,
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }))}`;
  const pem = String(account.private_key).replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const key = await crypto.subtle.importKey(
    "pkcs8", Uint8Array.from(atob(pem), (c) => c.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"],
  );
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)));

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${b64url(signature)}`,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || typeof body.access_token !== "string") {
    // В ответе Google на ошибку нет ни ключа, ни токена: только код и пояснение.
    throw new Error(`google token HTTP ${res.status}: ${String(body.error ?? "")} ${String(body.error_description ?? "")}`.trim());
  }
  cache.set(scope, { token: body.access_token, until: Date.now() + 55 * 60_000 });
  return body.access_token;
}

// Google отозвал или просрочил доступ владельца диска: его нужно подтвердить заново, повтор запроса не поможет.
export class GoogleAuthError extends Error {}

// Вход от имени владельца обычного Google Drive: постоянный ключ обновления меняется на токен доступа.
export async function ownerToken(clientId: string, clientSecret: string, refreshToken: string): Promise<string> {
  const cached = cache.get("owner");
  if (cached && cached.until > Date.now()) return cached.token;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token", client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || typeof body.access_token !== "string") {
    if (body.error === "invalid_grant") throw new GoogleAuthError("google access revoked or expired");
    throw new Error(`google token HTTP ${res.status}: ${String(body.error ?? "")}`.trim());
  }
  cache.set("owner", { token: body.access_token, until: Date.now() + 50 * 60_000 });
  return body.access_token;
}
