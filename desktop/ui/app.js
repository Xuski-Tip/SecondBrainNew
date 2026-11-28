"use strict";

// Окно приложения. Весь текст попадает в разметку только через textContent.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
const AGENT_TEXT = {
  connected: "подключён",
  not_installed: "не установлен на этом компьютере",
  failed: "не удалось подключить",
  "": "не подключён",
};

function setNote(node, text, isError = false) {
  node.textContent = text;
  node.classList.toggle("error", isError);
}

function formatMoment(iso) {
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return "";
  const sameDay = time.toDateString() === new Date().toDateString();
  return time.toLocaleString("ru-RU", sameDay ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" });
}

function plural(n, one, few, many) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  return mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? few : many;
}

function render(status) {
  $("login").hidden = status.signed_in;
  $("home").hidden = !status.signed_in;
  if (!status.signed_in) return;

  $("who").textContent = status.email ? `Вы вошли как ${status.email}` : "";
  $("sessions").textContent = `${status.sessions} ${plural(status.sessions, "сессия", "сессии", "сессий")} в базе`;
  $("last-sync").textContent = status.last_sync
    ? `Последняя синхронизация: ${formatMoment(status.last_sync)}`
    : "Синхронизаций ещё не было";
  $("sync").disabled = status.syncing;
  $("sync").textContent = status.syncing ? "Синхронизация идёт…" : "Синхронизировать сейчас";
  $("claude").textContent = AGENT_TEXT[status.claude] ?? status.claude;
  $("codex").textContent = AGENT_TEXT[status.codex] ?? status.codex;
  $("autostart").checked = status.autostart;
}

async function refresh() {
  render(await invoke("get_status"));
}

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("login-button");
  button.disabled = true;
  button.textContent = "Подключаю…";
  setNote($("login-note"), "");
  try {
    const status = await invoke("sign_in", { email: $("email").value, password: $("password").value });
    $("password").value = "";
    render(status);
    setNote($("sync-note"), "Готово. Первая отправка сессий уже идёт.");
  } catch (error) {
    setNote($("login-note"), String(error), true);
  } finally {
    button.disabled = false;
    button.textContent = "Войти и подключить";
  }
});

$("sync").addEventListener("click", () => {
  setNote($("sync-note"), "");
  invoke("sync_now");
});
$("dashboard").addEventListener("click", () => invoke("open_dashboard"));
$("autostart").addEventListener("change", async (event) => render(await invoke("set_autostart", { enabled: event.target.checked })));
$("sign-out").addEventListener("click", async () => {
  const question = "Выйти из учётной записи? Сессии перестанут отправляться, а Claude Code и Codex потеряют доступ к базе.";
  if (window.confirm(question)) render(await invoke("sign_out"));
});

listen("sync-started", refresh);
listen("sync-finished", (event) => {
  const stats = event.payload;
  refresh();
  if (stats.stopped) setNote($("sync-note"), stats.stopped, true);
  else if (stats.sent > 0) setNote($("sync-note"), `Отправлено: ${stats.sent}. Скрыто секретов: ${stats.masked}.`);
  else setNote($("sync-note"), "Новых сессий нет.");
});

refresh();
