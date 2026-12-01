// Управление пользователями. Вызывается из дашборда с сессией вошедшего пользователя.
// Каждое обращение заново проверяет, что вызывающий — администратор общей базы:
// кнопки в интерфейсе скрыты у остальных, но защита находится здесь, а не в интерфейсе.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { parseSectionId, parseSections, type SectionGrant } from "../_shared/sections.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!SUPABASE_URL || !SERVICE_KEY) {
  throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not configured");
}
const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

const ROLES = ["reader", "editor", "admin"];
// «Инвестор» — не роль в общей базе, а отдельный уровень: только назначенные проекты, но по ним всё.
const INVESTOR = "investor";
const TABS = ["overview", "graph", "projects", "records", "drive", "new"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const RATE_LIMIT_PER_MIN = 60;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
  "Access-Control-Max-Age": "86400",
};

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...CORS } });
}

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

class Refused extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

function userId(body: Record<string, unknown>, actor: string, allowSelf: boolean): string {
  const id = body.user_id;
  if (typeof id !== "string" || !UUID_RE.test(id)) throw new Refused("Не указан пользователь.");
  // Администратор не может понизить или удалить сам себя: иначе база останется без администратора.
  if (!allowSelf && id.toLowerCase() === actor.toLowerCase()) throw new Refused("Это действие нельзя применить к себе.");
  return id;
}

function password(body: Record<string, unknown>): string {
  const value = body.password;
  if (typeof value !== "string" || value.length < 8 || value.length > 72) {
    throw new Refused("Пароль должен быть от 8 до 72 символов.");
  }
  return value;
}

function role(body: Record<string, unknown>): string {
  const value = body.role;
  if (typeof value !== "string" || !(ROLES.includes(value) || value === INVESTOR)) throw new Refused("Неизвестная роль.");
  return value;
}

// Выключатель синхронизации: только явные true или false, чтобы опечатка в запросе не открыла приём сессий.
function flag(body: Record<string, unknown>, key: string): boolean {
  const value = body[key];
  if (typeof value !== "boolean") throw new Refused("Некорректный запрос.");
  return value;
}

function sections(body: Record<string, unknown>): SectionGrant[] {
  const grants = parseSections(body.sections);
  if (!grants) throw new Refused("Некорректный список разделов.");
  return grants;
}

async function applyRole(id: string, newRole: string): Promise<void> {
  if (newRole === INVESTOR) await rpc("admin_set_investor", { p_user_id: id, p_investor: true });
  else await rpc("admin_set_role", { p_user_id: id, p_role: newRole });
}

async function rpc(fn: string, params: Record<string, unknown> = {}): Promise<unknown> {
  const { data, error } = await db.rpc(fn, params);
  if (error) {
    console.error(`rpc ${fn} failed:`, error.message);
    throw new Error("database error");
  }
  return data;
}

async function handle(action: string, body: Record<string, unknown>, actor: string): Promise<unknown> {
  switch (action) {
    case "list":
      return { users: await rpc("admin_list_users"), projects: await rpc("admin_list_projects") };

    case "create": {
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      if (!EMAIL_RE.test(email)) throw new Refused("Укажите правильный email.");
      const newRole = role(body);
      // Поле необязательное: без него синхронизация включена, как и раньше.
      const sync = body.sync === undefined ? true : flag(body, "sync");
      // Разделы проверяются до создания учётной записи: с ошибкой в списке человек не заводится вовсе.
      const grants = body.sections === undefined || newRole === INVESTOR ? [] : sections(body);
      const { data, error } = await db.auth.admin.createUser({ email, password: password(body), email_confirm: true });
      if (error || !data.user) {
        if (error?.code === "email_exists" || error?.status === 422) throw new Refused("Пользователь с таким email уже есть.", 409);
        if (error?.code === "weak_password") throw new Refused("Пароль слишком простой.");
        console.error("create user failed:", error?.message);
        throw new Error("create failed");
      }
      // Триггер регистрации уже создал профиль, личное хранилище и доступ редактора; ставим нужный уровень.
      // Выключатель ставится раньше роли: у нового пользователя ещё нет токенов, так что окна,
      // в которое успела бы уйти сессия, не остаётся.
      if (!sync) await rpc("admin_set_sync", { p_user_id: data.user.id, p_enabled: false });
      await applyRole(data.user.id, newRole);
      if (grants.length > 0) await rpc("admin_set_sections", { p_user_id: data.user.id, p_sections: grants });
      return { user_id: data.user.id };
    }

    // Себе выключатель менять можно: администратор тоже вправе не отправлять свои сессии.
    case "set_sync":
      await rpc("admin_set_sync", { p_user_id: userId(body, actor, true), p_enabled: flag(body, "enabled") });
      return { ok: true };

    case "set_role":
      await applyRole(userId(body, actor, false), role(body));
      return { ok: true };

    case "set_projects": {
      const ids = body.project_ids;
      if (!Array.isArray(ids) || ids.length > 500 || ids.some((id) => typeof id !== "string" || !UUID_RE.test(id))) {
        throw new Refused("Некорректный список проектов.");
      }
      const target = userId(body, actor, false);
      if ((await rpc("investor_is", { p_user_id: target })) !== true) throw new Refused("Проекты назначаются только инвестору.");
      await rpc("admin_set_projects", { p_user_id: target, p_project_ids: [...new Set(ids)] });
      return { ok: true };
    }

    // Список открытых разделов заменяется целиком. Администратору он не нужен: тот видит всё.
    case "set_sections": {
      const grants = sections(body);
      const target = userId(body, actor, true);
      if ((await rpc("investor_is", { p_user_id: target })) === true) throw new Refused("Инвестору разделы не назначаются.");
      await rpc("admin_set_sections", { p_user_id: target, p_sections: grants });
      return { ok: true };
    }

    case "move_record": {
      const id = body.document_id;
      const section = parseSectionId(body.section_id);
      if (typeof id !== "string" || !UUID_RE.test(id) || section === null) throw new Refused("Некорректный запрос.");
      const { data, error } = await db.from("documents").select("id")
        .eq("id", id).eq("space_id", "00000000-0000-0000-0000-000000000001").maybeSingle();
      if (error) {
        console.error("move lookup failed:", error.message);
        throw new Error("database error");
      }
      if (!data) throw new Refused("Такой записи в общей базе нет.", 404);
      await rpc("admin_move_document", { p_document_id: id, p_section_id: section });
      return { ok: true };
    }

    case "set_tabs": {
      const tabs = body.hidden_tabs;
      if (!Array.isArray(tabs) || tabs.some((tab) => typeof tab !== "string" || !TABS.includes(tab))) {
        throw new Refused("Неизвестная вкладка.");
      }
      await rpc("admin_set_tabs", { p_user_id: userId(body, actor, true), p_tabs: [...new Set(tabs)] });
      return { ok: true };
    }

    case "set_password": {
      const { error } = await db.auth.admin.updateUserById(userId(body, actor, true), { password: password(body) });
      if (error) {
        if (error.code === "weak_password") throw new Refused("Пароль слишком простой.");
        console.error("set password failed:", error.message);
        throw new Error("update failed");
      }
      return { ok: true };
    }

    case "delete": {
      const { error } = await db.auth.admin.deleteUser(userId(body, actor, false));
      if (error) {
        console.error("delete user failed:", error.message);
        throw new Error("delete failed");
      }
      return { ok: true };
    }

    default:
      throw new Refused("Неизвестное действие.");
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST, OPTIONS", ...CORS } });

  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token) || token.length > 4096) return reply({ error: "Войдите заново." }, 401);
  const { data: session, error: sessionError } = await db.auth.getUser(token);
  const actor = session?.user?.id;
  if (sessionError || !actor) return reply({ error: "Войдите заново." }, 401);
  if (rateLimited(actor)) return reply({ error: "Слишком много запросов, подождите минуту." }, 429);

  try {
    if ((await rpc("admin_is_admin", { p_user_id: actor })) !== true) {
      return reply({ error: "Это доступно только администратору." }, 403);
    }
    const raw = await req.text();
    if (raw.length > 10_000) return reply({ error: "Запрос слишком большой." }, 413);
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new Refused("Некорректный запрос.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.action !== "string") {
      throw new Refused("Некорректный запрос.");
    }
    return reply(await handle(body.action, body, actor));
  } catch (err) {
    if (err instanceof Refused) return reply({ error: err.message }, err.status);
    return reply({ error: "Не получилось выполнить действие. Попробуйте позже." }, 500);
  }
});
