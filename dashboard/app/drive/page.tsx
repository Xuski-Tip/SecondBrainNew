"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { type DragEvent, type FormEvent, Suspense, useRef, useState } from "react";
import { Icon } from "@/components/Icon";
import { useAccess } from "@/lib/access";
import { type DriveItem, type Listing, formatSize, kindLabel, searchLabel } from "@/lib/files";
import { FilesError, filesCall, openFile, uploadFile } from "@/lib/filesApi";
import { formatDateTime } from "@/lib/format";
import { useLoad } from "@/lib/useLoad";

type Setup = { mode: "shared" | "personal" | null; root_name: string | null; service_account: string | null; personal_available: boolean };
type Upload = { key: string; name: string; share: number; error?: string; done?: boolean };
type Note = { text: string; error: boolean } | null;

const NOT_CONNECTED = "not_configured";

// Подключение хранилища: видит только администратор, пока оно не задано или когда он хочет его сменить.
function Connect({ onDone }: { onDone: () => void }) {
  const setup = useLoad(() => filesCall<Setup>("setup"), []);
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);

  async function run(action: string, payload: Record<string, unknown>, confirmText?: string) {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    setNote(null);
    try {
      const result = await filesCall<{ root_name: string }>(action, payload);
      setNote({ text: `Подключено: «${result.root_name}».`, error: false });
      onDone();
    } catch (err) {
      setNote({ text: err instanceof Error ? err.message : "Подключить не получилось.", error: true });
    } finally {
      setBusy(false);
    }
  }

  if (setup.error) return <p className="error">{setup.error}</p>;
  if (!setup.data) return <p className="muted">Проверяю подключение…</p>;
  const { mode, root_name, service_account, personal_available } = setup.data;
  // Смена хранилища не переносит файлы: прежние остаются в Google, но во вкладке их больше не будет.
  const switching = mode !== null ? "Сменить хранилище? Файлы из прежнего останутся в Google, но во вкладке показываться перестанут." : undefined;

  if (!personal_available && !service_account) {
    return <p className="error">На сервере не задан ни один вход в Google. Без него диск подключить нельзя.</p>;
  }

  return (
    <div className="stack" style={{ maxWidth: 680 }}>
      {mode && (
        <p>
          Сейчас файлы хранятся {mode === "personal" ? "в обычном Google Drive, в папке" : "на общем диске"}{" "}
          <strong>«{root_name ?? "без имени"}»</strong>.
        </p>
      )}

      {personal_available && mode !== "personal" && (
        <section className="sheet stack">
          <strong>Обычный Google Drive</strong>
          <p style={{ margin: 0 }}>
            Файлы лягут в папку «SBRezat — файлы» в том аккаунте Google, который уже подключён к системе для выгрузки записей.
            Ничего настраивать в Google не нужно.
          </p>
          <p className="muted small" style={{ margin: 0 }}>
            Вкладка видит только то, что создано через этот сайт. Файл, положенный в папку прямо в Google Drive,
            здесь не появится. Место считается из квоты этого аккаунта.
          </p>
          <div>
            <button type="button" className="primary" disabled={busy}
              onClick={() => run("connect_personal", {}, switching)}>Хранить в обычном Google Drive</button>
          </div>
        </section>
      )}

      {service_account && (
        <section className="sheet stack">
          <strong>Общий диск Google Workspace</strong>
          <ol className="atoms">
            <li>В Google Drive создайте общий диск или откройте существующий.</li>
            <li>
              В его участники добавьте этот адрес с ролью «Менеджер контента»:
              <code className="block" style={{ marginTop: 6 }}>{service_account}</code>
            </li>
            <li>Откройте диск в браузере, скопируйте адрес страницы и вставьте сюда.</li>
          </ol>
          <form className="line" onSubmit={(event: FormEvent) => { event.preventDefault(); run("connect", { drive: link.trim() }, switching); }}>
            <input required value={link} onChange={(e) => setLink(e.target.value)} maxLength={300}
              placeholder="https://drive.google.com/drive/folders/…" aria-label="Ссылка на общий диск" />
            <button type="submit" disabled={busy}>Подключить общий диск</button>
          </form>
        </section>
      )}
      <p className={note?.error ? "note error" : "note"} role="status">{note?.text}</p>
    </div>
  );
}

function Drive() {
  const access = useAccess();
  const folder = useSearchParams().get("folder") ?? "";
  const [version, setVersion] = useState(0);
  const [note, setNote] = useState<Note>(null);
  const [busy, setBusy] = useState(false);
  const [newFolder, setNewFolder] = useState<string | null>(null);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [over, setOver] = useState(false);
  const [changing, setChanging] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  const listing = useLoad(async () => {
    try {
      return await filesCall<Listing>("list", folder ? { folder_id: folder } : {});
    } catch (err) {
      if (err instanceof FilesError && err.code === NOT_CONNECTED) return null;
      throw err;
    }
  }, [folder, version]);

  const reload = () => setVersion((v) => v + 1);
  const data = listing.data;
  const canWrite = Boolean(data?.can_write);
  // В корне диска файлы не лежат: загрузка идёт в папку раздела или глубже.
  const canUpload = canWrite && folder !== "";

  async function run(action: string, payload: Record<string, unknown>, done: string) {
    setBusy(true);
    setNote(null);
    try {
      await filesCall(action, payload);
      setNote({ text: done, error: false });
      reload();
      return true;
    } catch (err) {
      setNote({ text: err instanceof Error ? err.message : "Не получилось выполнить действие.", error: true });
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function createFolder(event: FormEvent) {
    event.preventDefault();
    const name = (newFolder ?? "").trim();
    if (!name) return;
    if (await run("create_folder", { name, ...(folder ? { parent_id: folder } : {}) }, `Папка «${name}» создана.`)) setNewFolder(null);
  }

  function rename(item: DriveItem) {
    const name = window.prompt("Новое имя", item.name)?.trim();
    if (name && name !== item.name) run("rename", { file_id: item.id, name }, `«${item.name}» переименован в «${name}».`);
  }

  function trash(item: DriveItem) {
    const what = item.kind === "folder" ? `папку «${item.name}» со всем содержимым` : `«${item.name}»`;
    if (window.confirm(`Переместить ${what} в корзину Google Drive? Оттуда его можно вернуть в течение 30 дней.`)) {
      run("trash", { file_id: item.id }, `«${item.name}» в корзине.`);
    }
  }

  async function open(item: DriveItem) {
    setBusy(true);
    setNote(null);
    try {
      await openFile(item.id, item.name);
    } catch (err) {
      setNote({ text: err instanceof Error ? err.message : "Открыть не получилось.", error: true });
    } finally {
      setBusy(false);
    }
  }

  async function upload(files: File[]) {
    if (!canUpload || files.length === 0) return;
    setNote(null);
    const batch = files.map((file, i) => ({ key: `${Date.now()}-${i}`, name: file.name, share: 0 }));
    setUploads((all) => [...all.filter((item) => !item.done), ...batch]);
    const patch = (key: string, change: Partial<Upload>) =>
      setUploads((all) => all.map((item) => (item.key === key ? { ...item, ...change } : item)));
    // По одному: так видно, какой файл идёт, и соединение не делится между десятком загрузок.
    for (let i = 0; i < files.length; i += 1) {
      try {
        await uploadFile(folder, files[i], (share) => patch(batch[i].key, { share }));
        patch(batch[i].key, { share: 1, done: true });
      } catch (err) {
        patch(batch[i].key, { error: err instanceof Error ? err.message : "Не загрузился." });
      }
    }
    reload();
  }

  function onDrop(event: DragEvent) {
    event.preventDefault();
    setOver(false);
    upload([...event.dataTransfer.files]);
  }

  if (listing.error) return <><h1>Google Drive</h1><p className="error">{listing.error}</p></>;
  if (listing.loading && data === undefined) return <><h1>Google Drive</h1><p className="muted">Открываю диск…</p></>;

  if (data === null || changing) {
    return (
      <>
        <h1>Google Drive</h1>
        {access.isAdmin ? (
          <>
            <p className="lead">Вкладка показывает диск компании. Подключается он один раз, для всех сразу.</p>
            <Connect onDone={() => { setChanging(false); reload(); }} />
            {changing && <p><button type="button" className="quiet" onClick={() => setChanging(false)}>Вернуться к файлам</button></p>}
          </>
        ) : (
          <p className="lead">Администратор ещё не подключил диск. Когда подключит, здесь появятся папки ваших разделов.</p>
        )}
      </>
    );
  }

  const listed = data as Listing;
  const here = listed.trail[listed.trail.length - 1]?.name ?? "Google Drive";

  return (
    <>
      <nav className="crumbs" aria-label="Путь">
        {folder === "" ? <span>Все разделы</span> : <Link href="/drive">Все разделы</Link>}
        {listed.trail.map((step, i) => (
          <span key={step.id}>
            <span className="sep" aria-hidden="true">/</span>
            {i === listed.trail.length - 1 ? <span>{step.name}</span> : <Link href={`/drive?folder=${step.id}`}>{step.name}</Link>}
          </span>
        ))}
      </nav>
      <h1>{here}</h1>
      {folder === "" && (
        <p className="lead">
          {access.isAdmin
            ? "Диск компании. Папки с номерами — разделы базы: кто какой раздел видит, задаётся в «Пользователях»."
            : "Папки разделов, которые вам открыты. Всё, что вы здесь создаёте, появляется на диске компании в Google."}
        </p>
      )}

      {canWrite && (
        <div className="line" style={{ marginBottom: 12 }}>
          {canUpload && (
            <>
              <button type="button" className="primary" disabled={busy} onClick={() => picker.current?.click()}>Загрузить файлы</button>
              <input ref={picker} type="file" multiple hidden
                onChange={(e) => { upload([...(e.target.files ?? [])]); e.target.value = ""; }} />
            </>
          )}
          {newFolder === null
            ? <button type="button" disabled={busy} onClick={() => setNewFolder("")}>Новая папка</button>
            : (
              <form onSubmit={createFolder} className="line" style={{ flex: "1 1 320px" }}>
                <input autoFocus required maxLength={255} value={newFolder} onChange={(e) => setNewFolder(e.target.value)}
                  placeholder="Имя папки" aria-label="Имя новой папки" />
                <button type="submit" disabled={busy}>Создать папку</button>
                <button type="button" className="quiet" onClick={() => setNewFolder(null)}>Отмена</button>
              </form>
            )}
        </div>
      )}
      <p className={note?.error ? "note error" : "note"} role="status">{note?.text}</p>

      {uploads.length > 0 && (
        <ul className="rows uploads" aria-label="Загрузки">
          {uploads.map((item) => (
            <li key={item.key}>
              <div className="static">
                <span className="ellipsis">{item.name}</span>
                <span className={item.error ? "small error" : "muted small"}>
                  {item.error ?? (item.done ? "загружен" : `${Math.round(item.share * 100)}%`)}
                </span>
              </div>
              {!item.error && !item.done && <div className="meter"><span style={{ width: `${Math.round(item.share * 100)}%` }} /></div>}
            </li>
          ))}
        </ul>
      )}

      <ul className={over ? "rows files over" : "rows files"}
        onDragOver={canUpload ? (event) => { event.preventDefault(); setOver(true); } : undefined}
        onDragLeave={canUpload ? () => setOver(false) : undefined}
        onDrop={canUpload ? onDrop : undefined}>
        {listed.items.length === 0 && (
          <li className="empty">
            {folder === ""
              ? "Вам пока не открыт ни один раздел. Обратитесь к администратору."
              : canUpload ? "Папка пуста. Перетащите сюда файлы или нажмите «Загрузить файлы»." : "Папка пуста."}
          </li>
        )}
        {listed.items.map((item) => (
          <li key={item.id}>
            <div className="file">
              <Icon name={item.kind === "folder" ? "projects" : "file"} size={20} />
              <div className="file-main">
                {item.kind === "folder"
                  ? <Link href={`/drive?folder=${item.id}`} className="file-name">{item.name}</Link>
                  : <button type="button" className="file-name" disabled={busy} onClick={() => open(item)}>{item.name}</button>}
                <div className="row-meta">
                  <span>{kindLabel(item)}</span>
                  {item.size !== null && <span>{formatSize(item.size)}</span>}
                  {item.modified && <span>изменён {formatDateTime(item.modified)}</span>}
                  {item.search && <span>{searchLabel(item.search)}</span>}
                </div>
              </div>
              <div className="file-actions">
                {item.link && <a href={item.link} target="_blank" rel="noopener noreferrer" className="small">В Google</a>}
                {/* Папка раздела в корне диска — это сам раздел: её не переименовывают и не удаляют. */}
                {canWrite && !(folder === "" && item.section_id !== null) && (
                  <>
                    <button type="button" className="quiet small" disabled={busy} onClick={() => rename(item)}>Переименовать</button>
                    <button type="button" className="quiet small danger" disabled={busy} onClick={() => trash(item)}>В корзину</button>
                  </>
                )}
              </div>
            </div>
          </li>
        ))}
      </ul>
      {listed.next_page_token && <p className="muted small" style={{ marginTop: 8 }}>Показаны первые 200. Остальное смотрите в подпапках или в самом Google Drive.</p>}

      {access.isAdmin && folder === "" && (
        <p className="muted small" style={{ marginTop: 20 }}>
          <button type="button" className="quiet" onClick={() => setChanging(true)}>Сменить хранилище</button>
        </p>
      )}
    </>
  );
}

export default function DrivePage() {
  return (
    <Suspense fallback={<p className="muted">Открываю диск…</p>}>
      <Drive />
    </Suspense>
  );
}
