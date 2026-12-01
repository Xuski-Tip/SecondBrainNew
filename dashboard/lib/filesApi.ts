import { downloadName, previewType } from "./files";
import { SUPABASE_URL, supabase } from "./supabase";

const FILES_URL = `${SUPABASE_URL}/functions/v1/files`;

// Ошибка сервера с кодом: по нему страница отличает «диск не подключён» от прочих отказов.
export class FilesError extends Error {
  constructor(message: string, public code: string | null = null) {
    super(message);
  }
}

async function post(action: string, payload: Record<string, unknown>): Promise<Response> {
  const { data } = await supabase.auth.getSession();
  if (!data.session) throw new FilesError("Сессия истекла, войдите заново.");
  return await fetch(FILES_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session.access_token}` },
    body: JSON.stringify({ action, ...payload }),
  });
}

async function refuse(res: Response): Promise<never> {
  const body = await res.json().catch(() => null);
  throw new FilesError(body?.error || "Сервер недоступен, попробуйте позже.", body?.code ?? null);
}

// Действие с диском. Права на него проверяет сервер по разделам человека.
export async function filesCall<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
  const res = await post(action, payload);
  if (!res.ok) await refuse(res);
  return await res.json() as T;
}

// Скачивает файл через сервер. Безопасные для показа типы открываются в новой вкладке, остальное сохраняется.
export async function openFile(fileId: string, name: string): Promise<void> {
  const res = await post("download", { file_id: fileId });
  if (!res.ok) await refuse(res);
  const fileName = downloadName(res.headers.get("Content-Disposition"), name);
  const preview = previewType(res.headers.get("X-File-Type"));
  // Тип задаётся явно и только из белого списка: содержимое не должно само решать, как его покажет браузер.
  const blob = new Blob([await res.blob()], { type: preview ?? "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  // Браузер может не дать открыть вкладку после ожидания ответа; тогда файл просто сохраняется.
  if (!preview || !window.open(url, "_blank")) {
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// Загружает файл прямо в Google по одноразовой заявке, которую открыл сервер. Сообщает долю загруженного.
export async function uploadFile(parentId: string, file: File, onProgress: (share: number) => void): Promise<void> {
  const session = await filesCall<{ upload_url: string; mime: string }>("upload_start", {
    parent_id: parentId, name: file.name, mime_type: file.type, size: file.size,
  });
  await new Promise<void>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("PUT", session.upload_url);
    request.setRequestHeader("Content-Type", session.mime);
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total);
    };
    request.onload = () => (request.status >= 200 && request.status < 300
      ? resolve()
      : reject(new FilesError("Google не принял файл. Попробуйте ещё раз.")));
    request.onerror = () => reject(new FilesError("Загрузка прервалась. Проверьте соединение и попробуйте ещё раз."));
    request.send(file);
  });
}
