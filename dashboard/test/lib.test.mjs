import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { TABS, tabOf } from "../lib/access.ts";
import { ago, plural, sourceColor, sourceLabel } from "../lib/format.ts";

describe("сборщик на сайте", () => {
  it("совпадает с исходным файлом сборщика", () => {
    // Участники скачивают сборщик с сайта; устаревшая копия означала бы старую маскировку секретов.
    const read = (relative) => fs.readFileSync(new URL(relative, import.meta.url), "utf8").replace(/\r\n/g, "\n");
    assert.equal(read("../public/second-brain-collector.mjs"), read("../../collector/second-brain-collector.mjs"));
  });
});

describe("plural", () => {
  it("склоняет слово по числу", () => {
    const word = (n) => plural(n, "запись", "записи", "записей").replace(/^[\d\s  ]+/, "");
    assert.deepEqual([1, 21, 101].map(word), ["запись", "запись", "запись"]);
    assert.deepEqual([2, 3, 4, 22, 34].map(word), ["записи", "записи", "записи", "записи", "записи"]);
    assert.deepEqual([0, 5, 11, 12, 14, 19, 25, 111, 112].map(word), Array(9).fill("записей"));
  });

  it("ставит число перед словом", () => {
    assert.match(plural(35, "запись", "записи", "записей"), /^35 записей$/);
  });
});

describe("источники", () => {
  it("даёт известному источнику подпись и свой цвет", () => {
    assert.equal(sourceLabel("claude_code"), "Claude Code");
    assert.equal(sourceColor("claude_code"), "var(--series-1)");
    assert.equal(sourceColor("codex"), "var(--series-2)");
  });

  it("неизвестный источник показывает как есть, нейтральным цветом", () => {
    assert.equal(sourceLabel("jira"), "jira");
    assert.equal(sourceColor("jira"), "var(--series-other)");
  });
});

describe("ago", () => {
  const before = (ms) => new Date(Date.now() - ms).toISOString();

  it("описывает давность словами", () => {
    assert.equal(ago(null), "никогда");
    assert.equal(ago(before(10_000)), "только что");
    assert.equal(ago(before(23 * 60_000)), "23 мин назад");
    assert.equal(ago(before(5 * 3_600_000)), "5 ч назад");
    assert.equal(ago(before(3 * 86_400_000)), "3 дн назад");
  });
});

describe("tabOf", () => {
  it("сопоставляет адрес страницы разделу, который можно скрыть", () => {
    assert.equal(tabOf("/"), "overview");
    assert.equal(tabOf("/graph"), "graph");
    assert.equal(tabOf("/projects/foodflow"), "projects");
    assert.equal(tabOf("/records/11111111-2222-3333-4444-555555555555"), "records");
    assert.equal(tabOf("/new"), "new");
  });

  it("настройки, поиск и управление пользователями скрыть нельзя", () => {
    for (const page of ["/settings", "/search", "/admin"]) assert.equal(tabOf(page), null);
  });

  it("список скрываемых разделов совпадает с тем, что принимает сервер", () => {
    assert.deepEqual(TABS.map((tab) => tab.key), ["overview", "graph", "projects", "records", "new"]);
  });
});
