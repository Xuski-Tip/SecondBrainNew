"use strict";

// Страница входа. После удачного входа приложение само переводит окно на сайт базы.
// Весь текст попадает в разметку только через textContent.
const { invoke } = window.__TAURI__.core;

const $ = (id) => document.getElementById(id);

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("login-button");
  const note = $("login-note");
  button.disabled = true;
  button.textContent = "Подключаю…";
  note.textContent = "";
  note.classList.remove("error");
  try {
    await invoke("sign_in", { email: $("email").value, password: $("password").value });
    $("password").value = "";
    note.textContent = "Готово. Открываю базу…";
  } catch (error) {
    note.textContent = String(error);
    note.classList.add("error");
    button.disabled = false;
    button.textContent = "Войти и подключить";
  }
});
