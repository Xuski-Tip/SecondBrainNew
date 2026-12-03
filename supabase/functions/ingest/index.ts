// Приём записей от сборщика сессий (Claude Code, Codex).
// POST JSON с заголовком Authorization: Bearer sbr_... (личный токен участника).
// GET с тем же заголовком отвечает, включена ли пользователю синхронизация: сборщик спрашивает это
// до отправки, чтобы при выключенной синхронизации текст сессий вообще не покидал компьютер.
// Секреты маскируются здесь повторно: сборщик делает это у себя, но серверу
// нельзя полагаться на то, что у всех стоит свежая версия сборщика.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { SYNC_DISABLED } from "../_shared/access.ts";
import { realProject } from "../_shared/project.ts";
import { chunkText, maskSecrets } from "../_shared/text.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!SUPABASE_URL || !SERVICE_KEY) {
  throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not configured");
}
const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const SOURCES = ["claude_code", "codex"];
const MAX_BODY_CHARS = 1_500_000;
const MAX_CONTENT_CHARS = 400_000;
const RATE_LIMIT_PER_MIN = 240;

// --- Вспомогательное ---
const hits = new Map<string, { count: number; resetAt: number }>();
function rateLimited(key: string): boolean {
  const now = Date.now();
  const entry = hits.get(key);
  if (!entry || entry.resetAt < now) {
    if (hits.size > 5_000) hits.clear();
    hits.set(key, { count: 1, resetAt: now + 60_000 });
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_LIMIT_PER_MIN;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

class BadRequest extends Error {}

// Сборщик присылает заголовок и текст сжатыми (gzip + base64) в поле payload_gz.
// Распакованное проходит те же проверки длины и ту же маскировку секретов, что и обычные поля.
const MAX_UNPACKED_BYTES = 2_000_000;
async function unpack(encoded: string): Promise<Record<string, unknown>> {
  try {
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_UNPACKED_BYTES) {
        await reader.cancel();
        throw new Error("too large");
      }
      parts.push(value);
    }
    const all = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      all.set(part, offset);
      offset += part.length;
    }
    const data = JSON.parse(new TextDecoder().decode(all));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not an object");
    return data;
  } catch {
    throw new BadRequest("invalid payload_gz");
  }
}

function text(body: Record<string, unknown>, key: string, max: number, required: boolean): string | null {
  const value = body[key];
  if (value === undefined || value === null || value === "") {
    if (required) throw new BadRequest(`missing field: ${key}`);
    return null;
  }
  if (typeof value !== "string") throw new BadRequest(`field must be a string: ${key}`);
  if (value.length > max) throw new BadRequest(`field too long: ${key}`);
  return value;
}

function date(body: Record<string, unknown>, key: string): string | null {
  const value = text(body, key, 40, false);
  if (value === null) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new BadRequest(`invalid date: ${key}`);
  return parsed.toISOString();
}

// --- HTTP ---
Deno.serve(async (req: Request) => {
  if (req.method !== "POST" && req.method !== "GET") {
    return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  }

  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!/^sbr_[0-9a-f]{64}$/.test(token)) return reply({ error: "unauthorized" }, 401);
  const tokenHash = await sha256Hex(token);
  if (rateLimited(tokenHash)) return reply({ error: "too many requests" }, 429);

  const { data: userId, error: authError } = await db.rpc("agent_resolve_token", { p_token_hash: tokenHash });
  if (authError) {
    console.error("token lookup failed:", authError.message);
    return reply({ error: "internal error" }, 500);
  }
  if (!userId) return reply({ error: "unauthorized" }, 401);

  // Выключатель администратора проверяется до чтения тела: при отказе текст сессии не разбирается и не сохраняется.
  const { data: syncEnabled, error: syncError } = await db.rpc("agent_sync_enabled", { p_user_id: userId });
  if (syncError) {
    console.error("sync switch lookup failed:", syncError.message);
    return reply({ error: "internal error" }, 500);
  }
  if (req.method === "GET") return reply({ sync: syncEnabled === true });
  if (syncEnabled !== true) return reply({ error: SYNC_DISABLED }, 403);

  const raw = await req.text();
  if (raw.length > MAX_BODY_CHARS) return reply({ error: "request too large" }, 413);

  try {
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new BadRequest("invalid JSON");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new BadRequest("invalid JSON");
    if (typeof body.payload_gz === "string") {
      const packed = await unpack(body.payload_gz);
      body.title = packed.title;
      body.content = packed.content;
    }

    const source = text(body, "source", 20, true)!;
    if (!SOURCES.includes(source)) throw new BadRequest("unknown source");
    const externalId = text(body, "external_id", 200, true)!;
    const title = maskSecrets(text(body, "title", 500, true)!);
    const content = maskSecrets(text(body, "content", MAX_CONTENT_CHARS, true)!);
    // Папка без репозитория проектом не считается: такая сессия сохраняется без проекта.
    const project = realProject(text(body, "project_key", 300, false), text(body, "project_name", 200, false));
    const metadata: Record<string, string> = {};
    for (const key of ["machine", "branch"]) {
      const value = text(body, key, 200, false);
      if (value) metadata[key] = value;
    }

    const pieces = chunkText(`${title.text}\n\n${content.text}`);
    const { data: documentId, error } = await db.rpc("agent_ingest_record", {
      p_user_id: userId,
      p_source: source,
      p_external_id: externalId,
      p_title: title.text,
      p_content: content.text,
      p_chunks: pieces.map((piece) => ({ content: piece })),
      p_project_key: project?.key ?? null,
      p_project_name: project?.name ?? null,
      p_started_at: date(body, "started_at"),
      p_last_activity_at: date(body, "last_activity_at"),
      p_metadata: metadata,
    });
    if (error) {
      if (["no write access to this space", "record belongs to another user"].includes(error.message)) {
        return reply({ error: error.message }, 403);
      }
      console.error("ingest failed:", error.message);
      return reply({ error: "internal error" }, 500);
    }
    return reply({ document_id: documentId, chunks: pieces.length, masked: title.masked + content.masked });
  } catch (err) {
    if (err instanceof BadRequest) return reply({ error: err.message }, 400);
    console.error("ingest crashed:", (err as Error).message);
    return reply({ error: "internal error" }, 500);
  }
});
