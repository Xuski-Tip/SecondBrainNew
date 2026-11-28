#!/usr/bin/env node
// Разовое получение разрешения на запись в ваш Google Drive.
// Запуск: node google-drive-auth.mjs
// Скрипт спросит Client ID и Client Secret, откроет страницу Google для подтверждения
// и покажет refresh token, который нужно вставить в секреты Supabase.
//
// Запрашивается право drive.file: система видит и меняет только файлы, которые создала сама.
// Остальное содержимое вашего Drive ей недоступно.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import readline from "node:readline";

const PORT = 53682;
const REDIRECT = `http://127.0.0.1:${PORT}`;
const SCOPE = "https://www.googleapis.com/auth/drive.file";

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (question) => new Promise((resolve) => rl.question(question, (answer) => resolve(answer.trim())));

const clientId = await ask("Client ID: ");
const clientSecret = await ask("Client Secret: ");
rl.close();
if (!clientId || !clientSecret) {
  console.error("Нужны оба значения: Client ID и Client Secret.");
  process.exit(1);
}

// state защищает от подмены ответа другим сайтом, открытым в браузере.
const state = crypto.randomBytes(16).toString("hex");
const authUrl = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
  client_id: clientId,
  redirect_uri: REDIRECT,
  response_type: "code",
  scope: SCOPE,
  access_type: "offline",
  prompt: "consent",
  state,
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, REDIRECT);
  const finish = (text, code = 0) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(text);
    server.close();
    setTimeout(() => process.exit(code), 200);
  };
  if (url.searchParams.get("state") !== state) {
    res.writeHead(400).end();
    return;
  }
  if (url.searchParams.get("error")) {
    console.error(`Google отказал: ${url.searchParams.get("error")}`);
    finish("Доступ не выдан. Вернитесь в терминал.", 1);
    return;
  }
  try {
    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: url.searchParams.get("code") ?? "",
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: REDIRECT,
        grant_type: "authorization_code",
      }),
    });
    const body = await response.json();
    if (!response.ok || !body.refresh_token) {
      throw new Error(body.error_description || body.error || "Google не вернул refresh token");
    }
    console.log("\nГотово. Добавьте в секреты Supabase (Edge Functions → Secrets):\n");
    console.log(`GDRIVE_CLIENT_ID       ${clientId}`);
    console.log("GDRIVE_CLIENT_SECRET   тот же Client Secret, что вы ввели выше");
    console.log(`GDRIVE_REFRESH_TOKEN   ${body.refresh_token}`);
    console.log("\nЭти значения дают доступ к файлам системы в вашем Drive: не пересылайте их и не вставляйте в чаты.");
    finish("Готово. Окно можно закрыть и вернуться в терминал.");
  } catch (err) {
    console.error(`Не получилось: ${err.message}`);
    finish("Не получилось. Подробности в терминале.", 1);
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log("\nОткрываю страницу Google. Если она не открылась, перейдите по ссылке вручную:\n");
  console.log(authUrl + "\n");
  const opener = process.platform === "win32" ? ["cmd", ["/c", "start", "", authUrl]]
    : process.platform === "darwin" ? ["open", [authUrl]] : ["xdg-open", [authUrl]];
  try {
    spawn(opener[0], opener[1], { stdio: "ignore", detached: true }).unref();
  } catch {
    // ссылка уже напечатана выше
  }
});
