// Обмен с Google Drive. Каждые 15 минут функцию вызывает планировщик базы (pg_cron).
//
// Выгрузка: записи общей базы пишутся в Drive файлами Markdown по папкам проектов.
//   Идёт от имени владельца Drive (OAuth, право drive.file: только файлы, созданные этой системой).
//   Секреты: GDRIVE_CLIENT_ID, GDRIVE_CLIENT_SECRET, GDRIVE_REFRESH_TOKEN.
// Загрузка: файлы из одной папки Drive становятся документами общей базы.
//   Идёт через сервисный аккаунт с правом только на чтение; папка должна быть открыта ему.
//   Секреты: GDRIVE_SA_KEY (JSON-ключ целиком), GDRIVE_IMPORT_FOLDER_ID.
// Каждая половина работает независимо и молча пропускается, пока её секреты не заданы.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { type ExportDoc, fileName, safeName, toMarkdown } from "../_shared/markdown.ts";
import { chunkText } from "../_shared/text.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!SUPABASE_URL || !SERVICE_KEY) {
  throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not configured");
}
const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const env = (name: string) => (Deno.env.get(name) ?? "").trim();
const CLIENT_ID = env("GDRIVE_CLIENT_ID");
const CLIENT_SECRET = env("GDRIVE_CLIENT_SECRET");
const REFRESH_TOKEN = env("GDRIVE_REFRESH_TOKEN");
const SA_KEY = env("GDRIVE_SA_KEY");
const IMPORT_FOLDER = env("GDRIVE_IMPORT_FOLDER_ID");

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const TIME_BUDGET_MS = 100_000;
const EXPORT_PER_RUN = 15;
const IMPORT_PER_RUN = 15;
const MAX_IMPORT_BYTES = 5_000_000;
const MAX_CONTENT_CHARS = 400_000;

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function rpc<T>(fn: string, params: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await db.rpc(fn, params);
  if (error) throw new Error(`rpc ${fn}: ${error.message}`);
  return data as T;
}

class DriveError extends Error {
  constructor(public status: number, detail: string) {
    super(`drive HTTP ${status}: ${detail.replace(/\s+/g, " ").slice(0, 300)}`);
  }
}

async function google(token: string, url: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(url, {
    ...init,
    headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new DriveError(res.status, await res.text().catch(() => ""));
  return res;
}

async function tokenRequest(params: Record<string, string>): Promise<string> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || typeof body.access_token !== "string") {
    throw new Error(`token HTTP ${res.status}: ${String(body.error ?? "")} ${String(body.error_description ?? "")}`.trim());
  }
  return body.access_token;
}

// ---------------------------------------------------------------------------
// Выгрузка
// ---------------------------------------------------------------------------

async function createFolder(token: string, name: string, parent: string | null): Promise<string> {
  const res = await google(token, `${API}/files?fields=id`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, mimeType: FOLDER_MIME, ...(parent ? { parents: [parent] } : {}) }),
  });
  return (await res.json()).id as string;
}

// Папка существует и не в корзине. Удалённую вручную папку создаём заново.
async function folderAlive(token: string, id: string): Promise<boolean> {
  try {
    const res = await google(token, `${API}/files/${encodeURIComponent(id)}?fields=id,trashed`);
    return (await res.json()).trashed !== true;
  } catch (err) {
    if (err instanceof DriveError && err.status === 404) return false;
    throw err;
  }
}

async function uploadFile(token: string, fileId: string | null, name: string, parent: string, markdown: string): Promise<string> {
  const boundary = `sb${crypto.randomUUID().replaceAll("-", "")}`;
  const meta = fileId ? { name } : { name, parents: [parent], mimeType: "text/markdown" };
  const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
    `--${boundary}\r\nContent-Type: text/markdown; charset=UTF-8\r\n\r\n${markdown}\r\n--${boundary}--`;
  const res = await google(token, `${UPLOAD}${fileId ? `/${encodeURIComponent(fileId)}` : ""}?uploadType=multipart&fields=id`, {
    method: fileId ? "PATCH" : "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  });
  return (await res.json()).id as string;
}

async function runExport(deadline: number) {
  const result = { configured: false, exported: 0, failed: 0, error: null as string | null };
  if (!CLIENT_ID || !CLIENT_SECRET || !REFRESH_TOKEN) return result;
  result.configured = true;
  try {
    const token = await tokenRequest({
      grant_type: "refresh_token", client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: REFRESH_TOKEN,
    });

    let root = await rpc<string | null>("drive_setting_get", { p_key: "root_folder_id" });
    if (!root || !(await folderAlive(token, root))) {
      root = await createFolder(token, "Second Brain", null);
      await rpc("drive_setting_set", { p_key: "root_folder_id", p_value: root });
    }

    const docs = await rpc<ExportDoc[]>("drive_export_claim", { p_limit: EXPORT_PER_RUN });
    const folders = new Map<string, string>();
    for (const doc of docs) {
      if (Date.now() > deadline) break;
      try {
        // Папка проекта; записи без проекта лежат в «Без проекта».
        const key = doc.project_id ?? "none";
        let folder = folders.get(key) ?? doc.project_folder ?? (doc.project_id ? null : await rpc<string | null>("drive_setting_get", { p_key: "no_project_folder_id" }));
        if (!folder || (!folders.has(key) && !(await folderAlive(token, folder)))) {
          folder = await createFolder(token, safeName(doc.project_name ?? "Без проекта"), root);
          if (doc.project_id) await rpc("drive_project_folder_set", { p_project_id: doc.project_id, p_folder_id: folder });
          else await rpc("drive_setting_set", { p_key: "no_project_folder_id", p_value: folder });
        }
        folders.set(key, folder);

        const name = fileName(doc);
        const markdown = toMarkdown(doc);
        let fileId: string;
        try {
          fileId = await uploadFile(token, doc.file_id, name, folder, markdown);
        } catch (err) {
          // Файл удалили в Drive вручную: создаём заново.
          if (doc.file_id && err instanceof DriveError && err.status === 404) fileId = await uploadFile(token, null, name, folder, markdown);
          else throw err;
        }
        await rpc("drive_export_done", { p_document_id: doc.doc_id, p_file_id: fileId });
        result.exported += 1;
      } catch (err) {
        result.failed += 1;
        console.error(`export failed for ${doc.doc_id}:`, (err as Error).message);
        // Отказ в доступе или исчерпанная квота касаются всех файлов сразу: дальше не идём.
        if (err instanceof DriveError && [401, 403, 429].includes(err.status)) {
          result.error = (err as Error).message;
          break;
        }
      }
    }
  } catch (err) {
    result.error = (err as Error).message;
    console.error("export stopped:", result.error);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Загрузка
// ---------------------------------------------------------------------------

const b64url = (input: string | Uint8Array) =>
  btoa(typeof input === "string" ? input : String.fromCharCode(...input))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function serviceAccountToken(): Promise<string> {
  const account = JSON.parse(SA_KEY);
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({
    iss: account.client_email,
    scope: "https://www.googleapis.com/auth/drive.readonly",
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
  return await tokenRequest({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: `${unsigned}.${b64url(signature)}`,
  });
}

type DriveFile = { id: string; name: string; mimeType: string; modifiedTime: string; webViewLink?: string; size?: string };

// Как получить текст файла; null — формат не читается как текст.
function textUrl(file: DriveFile): string | null {
  const id = encodeURIComponent(file.id);
  if (file.mimeType === "application/vnd.google-apps.document") return `${API}/files/${id}/export?mimeType=text/plain`;
  if (file.mimeType === "application/vnd.google-apps.spreadsheet") return `${API}/files/${id}/export?mimeType=text/csv`;
  const plain = file.mimeType.startsWith("text/") || ["application/json", "application/x-yaml"].includes(file.mimeType)
    || /\.(md|markdown|txt|csv|json|ya?ml)$/i.test(file.name);
  if (plain && Number(file.size ?? 0) <= MAX_IMPORT_BYTES) return `${API}/files/${id}?alt=media`;
  return null;
}

async function runImport(deadline: number) {
  const result = {
    configured: false, folder: null as string | null, subfolders: 0,
    imported: 0, unchanged: 0, unsupported: 0, failed: 0, error: null as string | null,
  };
  if (!SA_KEY || !IMPORT_FOLDER) return result;
  result.configured = true;
  try {
    const token = await serviceAccountToken();
    // Сначала убеждаемся, что папка видна сервисному аккаунту: иначе пустой список
    // нельзя отличить от папки, к которой нет доступа.
    const folderId = IMPORT_FOLDER.replace(/['\\]/g, "");
    const folder = await (await google(token, `${API}/files/${encodeURIComponent(folderId)}?fields=name,mimeType`)).json();
    if (folder.mimeType !== FOLDER_MIME) throw new Error("GDRIVE_IMPORT_FOLDER_ID указывает не на папку");
    result.folder = folder.name;
    const subfolders = await (await google(token, `${API}/files?${new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false and mimeType = '${FOLDER_MIME}'`, fields: "files(id)", pageSize: "100",
    })}`)).json();
    result.subfolders = (subfolders.files ?? []).length;
    const known = new Map((await rpc<{ file_id: string; modified: string }[]>("drive_import_state")).map((row) => [row.file_id, row.modified]));

    const files: DriveFile[] = [];
    let pageToken = "";
    do {
      const query = new URLSearchParams({
        q: `'${IMPORT_FOLDER.replace(/['\\]/g, "")}' in parents and trashed = false and mimeType != '${FOLDER_MIME}'`,
        fields: "nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink,size)",
        pageSize: "200",
        ...(pageToken ? { pageToken } : {}),
      });
      const page = await (await google(token, `${API}/files?${query}`)).json();
      files.push(...(page.files ?? []));
      pageToken = page.nextPageToken ?? "";
    } while (pageToken && files.length < 2_000);

    for (const file of files) {
      if (known.get(file.id) === file.modifiedTime || known.get(file.id) === "exported") {
        result.unchanged += 1;
        continue;
      }
      const url = textUrl(file);
      if (!url) {
        result.unsupported += 1;
        continue;
      }
      if (result.imported + result.failed >= IMPORT_PER_RUN || Date.now() > deadline) break;
      try {
        const text = (await (await google(token, url)).text()).replace(/^\ufeff/, "").slice(0, MAX_CONTENT_CHARS);
        const title = file.name.replace(/\.(md|markdown|txt|csv|json|ya?ml)$/i, "").slice(0, 500) || "Без названия";
        await rpc("drive_import_document", {
          p_file_id: file.id,
          p_title: title,
          p_content: text.trim() || "(пустой файл)",
          p_chunks: chunkText(`${title}\n\n${text}`).map((content) => ({ content })),
          p_modified: file.modifiedTime,
          p_link: file.webViewLink ?? "",
        });
        result.imported += 1;
      } catch (err) {
        result.failed += 1;
        console.error(`import failed for ${file.id}:`, (err as Error).message);
      }
    }
  } catch (err) {
    result.error = (err as Error).message;
    console.error("import stopped:", result.error);
  }
  return result;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const secret = req.headers.get("x-cron-secret") ?? "";
  if (!/^[0-9a-f]{64}$/.test(secret)) return reply({ error: "unauthorized" }, 401);
  const { data: allowed, error } = await db.rpc("cards_check_secret", { p_secret: secret });
  if (error) return reply({ error: "internal error" }, 500);
  if (!allowed) return reply({ error: "unauthorized" }, 401);

  const started = Date.now();
  // Загрузке оставляем вторую половину времени, даже если выгрузка большая.
  const exported = await runExport(started + TIME_BUDGET_MS / 2);
  const imported = await runImport(started + TIME_BUDGET_MS);
  return reply({ export: exported, import: imported });
});
