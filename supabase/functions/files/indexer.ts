// Разборщик файлов: обходит папки разделов на диске и кладёт текст новых и изменившихся файлов в базу,
// чтобы он находился поиском. Запускается планировщиком базы через действие index функции `files`.
//
// Текст из Word, Excel, PowerPoint, PDF и картинок достаёт сам Google: файл копируется во временную папку
// в формате Google (сканы при этом распознаются), из копии берётся текст, копия удаляется.
// Так функции не нужны свои разборщики форматов, а распознавание сканов не стоит отдельных денег.
import { embed } from "../_shared/embed.ts";
import { extractPlan, FOLDER_MIME, isDriveId, tidyText } from "../_shared/files.ts";
import { GoogleAuthError } from "../_shared/google.ts";
import { chunkText, maskSecrets } from "../_shared/text.ts";

const API = "https://www.googleapis.com/drive/v3";
const WORK_FOLDER_NAME = "SBRezat — служебное";
const MAX_FILES = 5_000;
const MAX_FOLDERS = 500;
const MAX_ATTEMPTS = 3;
const EMBED_PER_RUN = 320;
const EMBED_BATCH = 64;

export type IndexContext = {
  mode: "shared" | "personal";
  rootId: string;
  // Обращение к Google от имени системы; при отказе бросает ошибку с полем status.
  google: (url: string, init?: RequestInit) => Promise<Response>;
  rpc: <T>(fn: string, params?: Record<string, unknown>) => Promise<T>;
  // Момент, после которого новые файлы в работу не берутся.
  deadline: number;
};

type DriveFile = {
  id: string; name: string; mimeType: string; size?: string; modifiedTime: string; webViewLink?: string;
};
export type Found = DriveFile & { sectionId: number };
type State = { file_id: string; name: string; section_id: number | null; modified: string; status: string; attempts: number };

const fileUrl = (id: string, query: Record<string, string> = {}) =>
  `${API}/files/${encodeURIComponent(id)}?${new URLSearchParams({ supportsAllDrives: "true", ...query })}`;

const statusOf = (err: unknown) => (err as { status?: number }).status ?? 0;
// Отказ, который касается всех файлов сразу: продолжать обход бессмысленно.
const fatal = (err: unknown) => err instanceof GoogleAuthError || [401, 429].includes(statusOf(err))
  || (statusOf(err) === 403 && /quota|rateLimit/i.test((err as Error).message));

async function listFolder(ctx: IndexContext, parent: string): Promise<DriveFile[]> {
  const files: DriveFile[] = [];
  let pageToken = "";
  do {
    const query = new URLSearchParams({
      q: `'${parent}' in parents and trashed = false`,
      supportsAllDrives: "true",
      pageSize: "200",
      fields: "nextPageToken,files(id,name,mimeType,size,modifiedTime,webViewLink)",
      ...(ctx.mode === "shared" ? { corpora: "drive", driveId: ctx.rootId, includeItemsFromAllDrives: "true" } : {}),
      ...(pageToken ? { pageToken } : {}),
    });
    const page = await (await ctx.google(`${API}/files?${query}`)).json() as { files?: DriveFile[]; nextPageToken?: string };
    files.push(...(page.files ?? []));
    pageToken = page.nextPageToken ?? "";
  } while (pageToken && files.length < MAX_FILES);
  return files;
}

// Все файлы в папках разделов. complete = false значит, что обход упёрся в предел и список неполный:
// по неполному списку нельзя решать, что какой-то файл с диска пропал.
async function crawl(ctx: IndexContext, sections: { id: number; folder_id: string }[]): Promise<{ files: Found[]; complete: boolean }> {
  const files: Found[] = [];
  const queue = sections.map((section) => ({ folderId: section.folder_id, sectionId: section.id }));
  let folders = 0;
  while (queue.length > 0) {
    if (folders >= MAX_FOLDERS || files.length >= MAX_FILES) return { files, complete: false };
    const { folderId, sectionId } = queue.shift()!;
    folders += 1;
    for (const file of await listFolder(ctx, folderId)) {
      if (file.mimeType === FOLDER_MIME) queue.push({ folderId: file.id, sectionId });
      else files.push({ ...file, sectionId });
    }
  }
  return { files, complete: true };
}

// Временная папка для копий. На обычном диске она лежит рядом с хранилищем, а не внутри него,
// поэтому во вкладке её не видно; на общем диске — в корне, где её видит только администратор.
export async function workFolder(ctx: IndexContext): Promise<string> {
  const saved = await ctx.rpc<string | null>("drive_setting_get", { p_key: "files_work_folder_id" });
  if (isDriveId(saved)) {
    const alive = await ctx.google(fileUrl(saved, { fields: "id,trashed" }))
      .then((res) => res.json()).then((meta) => meta.trashed !== true).catch(() => false);
    if (alive) return saved;
  }
  const res = await ctx.google(`${API}/files?${new URLSearchParams({ supportsAllDrives: "true", fields: "id" })}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: WORK_FOLDER_NAME, mimeType: FOLDER_MIME, ...(ctx.mode === "shared" ? { parents: [ctx.rootId] } : {}) }),
  });
  const id = (await res.json()).id as string;
  await ctx.rpc("drive_setting_set", { p_key: "files_work_folder_id", p_value: id });
  return id;
}

// Временную копию убираем насовсем; где на это нет права (общий диск), отправляем в корзину.
async function discard(ctx: IndexContext, id: string): Promise<void> {
  try {
    await ctx.google(fileUrl(id), { method: "DELETE" });
  } catch {
    await ctx.google(fileUrl(id, { fields: "id" }), {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }),
    }).catch((err) => console.error("temp copy left behind:", (err as Error).message));
  }
}

async function exportText(ctx: IndexContext, id: string, mimeType: string): Promise<string> {
  const url = `${API}/files/${encodeURIComponent(id)}/export?${new URLSearchParams({ mimeType })}`;
  return await (await ctx.google(url)).text();
}

// Текст файла или причина, по которой его нет.
export async function extract(ctx: IndexContext, file: Found, folder: () => Promise<string>): Promise<{ text: string } | { skip: string }> {
  const plan = extractPlan(file.mimeType, file.name, file.size ? Number(file.size) : null);
  if (plan.kind === "skip") return { skip: plan.reason };
  if (plan.kind === "export") return { text: await exportText(ctx, file.id, plan.as) };
  if (plan.kind === "media") return { text: await (await ctx.google(fileUrl(file.id, { alt: "media" }))).text() };

  const query: Record<string, string> = { supportsAllDrives: "true", fields: "id" };
  if (plan.ocr) query.ocrLanguage = "ru";
  const copy = await (await ctx.google(`${API}/files/${encodeURIComponent(file.id)}/copy?${new URLSearchParams(query)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: `разбор ${file.id}`, mimeType: plan.to, parents: [await folder()] }),
  })).json() as { id: string };
  try {
    return { text: await exportText(ctx, copy.id, plan.as) };
  } finally {
    await discard(ctx, copy.id);
  }
}

// Досчитывает отпечатки смысла кускам, у которых их нет: только что разобранным файлам и сессиям агентов.
async function embedBacklog(ctx: IndexContext): Promise<number> {
  let done = 0;
  while (done < EMBED_PER_RUN && Date.now() < ctx.deadline) {
    const rows = await ctx.rpc<{ id: number; content: string }[]>("embed_backlog_claim", { p_limit: EMBED_BATCH });
    if (rows.length === 0) break;
    const vectors = await embed(rows.map((row) => row.content));
    const items = rows.map((row, i) => ({ id: row.id, embedding: vectors[i] })).filter((item) => item.embedding !== null);
    // Ключа нет или сервис отказал: повторять в этом проходе незачем.
    if (items.length === 0) break;
    done += await ctx.rpc<number>("embed_backlog_save", { p_items: items });
    if (items.length < rows.length) break;
  }
  return done;
}

export async function runIndex(ctx: IndexContext, maxFiles: number): Promise<Record<string, unknown>> {
  const stats = {
    found: 0, indexed: 0, skipped: 0, failed: 0, renamed_or_moved: 0, removed: 0, waiting: 0, embedded: 0,
    complete: false, error: null as string | null,
  };
  try {
    const sections = await ctx.rpc<{ id: number; folder_id: string }[]>("files_sections");
    const { files, complete } = await crawl(ctx, sections);
    stats.found = files.length;
    stats.complete = complete;

    const state = new Map((await ctx.rpc<State[]>("files_index_state")).map((row) => [row.file_id, row]));
    const queue: Found[] = [];
    for (const file of files) {
      const known = state.get(file.id);
      if (!known || known.modified !== file.modifiedTime) queue.push(file);
      else if (known.status === "failed" && known.attempts < MAX_ATTEMPTS) queue.push(file);
      else if (known.name !== file.name || known.section_id !== file.sectionId) {
        await ctx.rpc("files_index_touch", { p_file_id: file.id, p_name: file.name.slice(0, 500), p_section_id: file.sectionId });
        stats.renamed_or_moved += 1;
      }
    }

    // Файлы, которых на диске больше нет. Только по полному обходу и только если разделы вообще нашлись:
    // иначе сбой списка стёр бы из поиска всё разом.
    if (complete && sections.length > 0) {
      const seen = new Set(files.map((file) => file.id));
      const gone = [...state.keys()].filter((id) => !seen.has(id));
      if (gone.length > 0) stats.removed = await ctx.rpc<number>("files_index_remove", { p_file_ids: gone });
    }

    // Свежие файлы первыми: человек только что загрузил и ждёт их в поиске.
    queue.sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime));
    let folderId: string | null = null;
    const folder = async () => (folderId ??= await workFolder(ctx));
    let taken = 0;
    for (const file of queue) {
      const mark = (status: string, note: string) => ctx.rpc("files_index_mark", {
        p_file_id: file.id, p_name: file.name.slice(0, 500), p_section_id: file.sectionId,
        p_modified: file.modifiedTime, p_status: status, p_note: note,
      });
      // Непригодные форматы отмечаются сразу и в предел не входят: на них не тратится время.
      const plan = extractPlan(file.mimeType, file.name, file.size ? Number(file.size) : null);
      if (plan.kind === "skip") {
        await mark("skipped", plan.reason);
        stats.skipped += 1;
        continue;
      }
      if (taken >= maxFiles || Date.now() > ctx.deadline) {
        stats.waiting += 1;
        continue;
      }
      taken += 1;
      try {
        const result = await extract(ctx, file, folder);
        const text = "text" in result ? tidyText(result.text) : "";
        if ("skip" in result || text.length === 0) {
          await mark("skipped", "skip" in result ? result.skip : "в файле не нашлось текста");
          stats.skipped += 1;
          continue;
        }
        // В документах встречаются пароли и ключи так же, как в переписке с агентами: в базу они не попадают.
        const content = maskSecrets(text).text;
        const title = file.name.slice(0, 500);
        await ctx.rpc("files_index_save", {
          p_file_id: file.id,
          p_title: title,
          p_content: content,
          // Отпечатки смысла считаются следующим шагом, порциями: вместе с текстом большого файла они не поместились бы в один запрос.
          p_chunks: chunkText(`${title}\n\n${content}`).map((piece) => ({ content: piece, embedding: null })),
          p_section_id: file.sectionId,
          p_modified: file.modifiedTime,
          p_meta: { modified: file.modifiedTime, link: file.webViewLink ?? "", mime: file.mimeType, size: file.size ? Number(file.size) : null },
        });
        stats.indexed += 1;
      } catch (err) {
        if (fatal(err)) throw err;
        console.error(`index failed for ${file.id}:`, (err as Error).message);
        await mark("failed", (err as Error).message);
        stats.failed += 1;
      }
    }
  } catch (err) {
    stats.error = (err as Error).message.slice(0, 300);
    console.error("index stopped:", stats.error);
  }

  // Отпечатки считаются и тогда, когда обход диска сорвался: сессиям агентов диск не нужен.
  stats.embedded = await embedBacklog(ctx).catch((err) => {
    console.error("embedding backlog failed:", (err as Error).message);
    return 0;
  });
  return stats;
}
