import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  briefInput, cleanUserText, maskSecrets, normalizeRemote, parseClaude, parseCodex, projectOf, syncAllowedBy, toRecord,
} from "../second-brain-collector.mjs";

const MASK = "[СКРЫТО]";
// Поддельные секреты собираются из частей, чтобы сканеры секретов не приняли тесты за утечку.
const fake = {
  github: "gh" + "p_" + "A".repeat(36),
  openai: "sk-" + "proj-" + "a1B2c3D4e5F6g7H8i9J0k1L2",
  jwt: ["eyJhbGciOiJIUzI1NiIs", "eyJpc3MiOiJzdXBhYmFzZSIs", "abcdefghijklmnop"].join("."),
  pem: "-----BEGIN RSA " + "PRIVATE KEY-----\nMIIabc\n-----END RSA " + "PRIVATE KEY-----",
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-collector-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const writeJsonl = (name, entries) => {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n"));
  return file;
};

describe("maskSecrets", () => {
  it("скрывает известные форматы ключей", () => {
    for (const secret of [fake.github, fake.openai, fake.jwt, fake.pem]) {
      const result = maskSecrets(`до ${secret} после`);
      assert.equal(result.masked, 1);
      assert.ok(!result.text.includes(secret.slice(0, 12)), `секрет остался: ${secret.slice(0, 6)}…`);
      assert.ok(result.text.includes(MASK));
    }
  });

  it("скрывает значения в строках вида ИМЯ=значение, сохраняя имя", () => {
    assert.equal(maskSecrets("PAYMENT_SECRET_KEY=zzTestOnly1234567890").text, `PAYMENT_SECRET_KEY=${MASK}`);
    assert.equal(maskSecrets("пароль = qwerty12345").text, `пароль = ${MASK}`);
  });

  it("скрывает пароль в адресе подключения и токен после Bearer", () => {
    assert.equal(
      maskSecrets("postgres://admin:Sup3rS3cret!@db.example.com:5432/app").text,
      `postgres://admin:${MASK}@db.example.com:5432/app`,
    );
    assert.equal(maskSecrets("Authorization: Bearer abcDEF123456789012345678").text, `Authorization: Bearer ${MASK}`);
  });

  it("не трогает обычный текст и код без значений", () => {
    for (const text of ["Обычный текст про токены и пароли без значений", "const token: string | null = null;"]) {
      assert.deepEqual(maskSecrets(text), { text, masked: 0 });
    }
  });

  it("не считает уже скрытое повторно", () => {
    const once = maskSecrets(`API_KEY=${fake.openai}`);
    assert.deepEqual(maskSecrets(once.text), { text: once.text, masked: 0 });
  });
});

describe("normalizeRemote", () => {
  it("приводит разные записи одного репозитория к одному ключу", () => {
    const expected = "github.com/acme/shop";
    assert.equal(normalizeRemote("https://github.com/Acme/Shop.git"), expected);
    assert.equal(normalizeRemote("git@github.com:Acme/Shop.git"), expected);
    assert.equal(normalizeRemote("ssh://git@github.com/Acme/Shop"), expected);
  });

  it("выбрасывает логин и токен из адреса", () => {
    assert.equal(normalizeRemote(`https://user:${fake.github}@github.com/acme/shop.git`), "github.com/acme/shop");
  });
});

describe("projectOf", () => {
  it("без папки или из корня диска проекта нет", () => {
    for (const cwd of [null, "", "C:\\", "/", "e:"]) assert.equal(projectOf(cwd).key, "local/без-проекта");
  });

  it("берёт проект из адреса git-репозитория, в том числе из вложенной папки", () => {
    const root = path.join(tmp, "repo-a");
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git", "config"), '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:Acme/Shop.git\n');
    assert.deepEqual(projectOf(path.join(root, "src", "deep")), { key: "github.com/acme/shop", name: "shop" });
  });

  it("без репозитория использует имя папки", () => {
    const dir = path.join(tmp, "Мой Проект");
    fs.mkdirSync(dir);
    assert.deepEqual(projectOf(dir), { key: "local/мой проект", name: "Мой Проект" });
  });
});

describe("cleanUserText", () => {
  it("убирает служебные напоминания, оставляя слова человека", () => {
    assert.equal(cleanUserText("Сделай отчёт <system-reminder>служебное</system-reminder>"), "Сделай отчёт");
  });

  it("отбрасывает служебные вставки клиента целиком", () => {
    assert.equal(cleanUserText("<environment_context>cwd=/x</environment_context>"), "");
    assert.equal(cleanUserText("<recommended_plugins> Here is a list"), "");
    assert.equal(cleanUserText("<local-command-stdout>ok</local-command-stdout>"), "");
  });

  it("достаёт сам запрос из обёртки Codex", () => {
    assert.equal(cleanUserText("# Files mentioned by the user:\n## a.py\n## My request for Codex:\nПочини тест"), "Почини тест");
  });
});

describe("briefInput", () => {
  it("показывает главное поле вызова инструмента одной строкой", () => {
    assert.equal(briefInput({ command: "npm  run\n build" }), "npm run build");
    assert.equal(briefInput({ file_path: "src/a.ts", other: 1 }), "src/a.ts");
    assert.equal(briefInput("  просто  текст "), "просто текст");
    assert.equal(briefInput(null), "");
    assert.equal(briefInput({ x: 1 }), '{"x":1}');
  });
});

describe("parseClaude и toRecord", () => {
  const id = "aaaaaaaa-0000-4000-8000-000000000001";
  const base = { sessionId: id, cwd: path.join(tmp, "demo-shop"), isSidechain: false };
  const file = writeJsonl(`${id}.jsonl`, [
    { type: "ai-title", aiTitle: "Настройка оплаты", sessionId: id },
    { type: "api-request", sessionId: id, params: { note: '"type":"user" внутри служебной записи' } },
    { ...base, type: "user", gitBranch: "main", timestamp: "2026-11-20T10:00:00.000Z",
      message: { role: "user", content: `Подключи оплату. Ключ: PAYMENT_SECRET_KEY=zzTestOnly1234567890 <system-reminder>служебное</system-reminder>` } },
    { ...base, type: "assistant", timestamp: "2026-11-20T10:01:00.000Z", message: { role: "assistant", content: [
      { type: "thinking", thinking: "скрытые рассуждения" },
      { type: "text", text: "Решение: используем вебхуки эквайринга вместо опроса статуса, потому что опрос теряет платежи при перезапуске сервера." },
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "npm install payments-sdk" } },
    ] } },
    { ...base, type: "user", timestamp: "2026-11-20T10:02:00.000Z", message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "t1", is_error: true, content: "npm ERR! 404 payments-sdk not found" },
    ] } },
    { ...base, isSidechain: true, type: "user", timestamp: "2026-11-20T10:02:30.000Z", message: { role: "user", content: "текст побочного агента" } },
    { ...base, isMeta: true, type: "user", timestamp: "2026-11-20T10:02:40.000Z", message: { role: "user", content: "служебная запись" } },
    { ...base, type: "assistant", timestamp: "2026-11-20T10:03:00.000Z", message: { role: "assistant", content: [
      { type: "text", text: "Исправление: пакет называется acquiring-sdk, установил его." },
    ] } },
  ]);

  it("собирает реплики, вызовы инструментов и ошибки, пропуская служебное", async () => {
    const session = await parseClaude(file);
    assert.equal(session.id, id);
    assert.equal(session.title, "Настройка оплаты");
    assert.equal(session.branch, "main");
    assert.equal(session.userTurns, 1);
    assert.equal(session.first, "2026-11-20T10:00:00.000Z");
    assert.equal(session.last, "2026-11-20T10:03:00.000Z");
    const text = session.blocks.map((block) => block.text).join("\n");
    assert.match(text, /→ Bash: npm install payments-sdk/);
    assert.match(text, /← ошибка: npm ERR! 404/);
    for (const hidden of ["скрытые рассуждения", "побочного агента", "служебная запись", "служебное"]) {
      assert.ok(!text.includes(hidden), `в запись попало лишнее: ${hidden}`);
    }
  });

  it("готовит запись к отправке: проект, заголовок, скрытые секреты", async () => {
    const built = toRecord(await parseClaude(file));
    assert.equal(built.record.source, "claude_code");
    assert.equal(built.record.external_id, id);
    assert.equal(built.record.title, "Настройка оплаты");
    assert.deepEqual([built.record.project_key, built.record.project_name], ["local/demo-shop", "demo-shop"]);
    assert.equal(built.masked, 1);
    assert.ok(!built.record.content.includes("zzTestOnly"));
    assert.match(built.record.content, /^Проект: demo-shop · Источник: Claude Code · Ветка: main/);
    assert.match(built.record.content, /### Пользователь\n[\s\S]*### Ассистент\n/);
  });

  it("не отправляет сессию без реплик человека", async () => {
    const empty = writeJsonl("empty.jsonl", [
      { ...base, type: "assistant", timestamp: "2026-11-20T10:00:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(500) }] } },
    ]);
    assert.equal(toRecord(await parseClaude(empty)), null);
  });

  it("от слишком длинной сессии оставляет начало и конец", async () => {
    const turns = [];
    for (let i = 0; i < 140; i += 1) {
      turns.push({ ...base, type: i % 2 ? "assistant" : "user", timestamp: new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString(),
        message: { role: i % 2 ? "assistant" : "user", content: `Реплика ${i}. ` + "слово ".repeat(1200) } });
    }
    const built = toRecord(await parseClaude(writeJsonl("long.jsonl", turns)));
    assert.ok(built.record.content.length <= 400_000, "запись длиннее, чем принимает сервер");
    assert.match(built.record.content, /середина сессии пропущена/);
    assert.match(built.record.content, /Реплика 0\./);
    assert.match(built.record.content, /Реплика 139\./);
  });
});

describe("parseCodex", () => {
  it("читает сессию Codex: папку, реплики и вызовы инструментов", async () => {
    const file = writeJsonl("rollout-2026-08-25T15-00-47-bbbb.jsonl", [
      { timestamp: "2026-08-25T15:00:47.000Z", type: "session_meta", payload: { id: "codex-1", cwd: path.join(tmp, "parser") } },
      { timestamp: "2026-08-25T15:00:48.000Z", type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "системные инструкции" }] } },
      { timestamp: "2026-08-25T15:00:49.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }] } },
      { timestamp: "2026-08-25T15:00:50.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Сделай парсер карточек товаров" }] } },
      { timestamp: "2026-08-25T15:00:55.000Z", type: "response_item", payload: { type: "custom_tool_call", name: "shell", input: "python parse.py" } },
      { timestamp: "2026-08-25T15:01:00.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Парсер готов." }] } },
    ]);
    const session = await parseCodex(file);
    assert.equal(session.source, "codex");
    assert.equal(session.id, "codex-1");
    assert.equal(session.userTurns, 1);
    assert.deepEqual(session.blocks, [
      { role: "user", text: "Сделай парсер карточек товаров" },
      { role: "assistant", text: "→ shell: python parse.py\nПарсер готов." },
    ]);
  });
});

describe("выключатель синхронизации", () => {
  it("запрещает отправку только явный ответ сервера", () => {
    assert.equal(syncAllowedBy(200, { sync: false }), false);
    assert.equal(syncAllowedBy(200, { sync: true }), true);
    // Прежний сервер не знает такого запроса, а сбой не повод молча перестать собирать: решит сервер при отправке.
    assert.equal(syncAllowedBy(405, null), true);
    assert.equal(syncAllowedBy(500, { sync: false }), true);
    assert.equal(syncAllowedBy(200, { sync: "false" }), true);
    assert.equal(syncAllowedBy(200, null), true);
  });
});
