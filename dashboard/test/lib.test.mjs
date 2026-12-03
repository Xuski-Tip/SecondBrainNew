import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { firstOpen, isAdminOnly, TABS, tabOf } from "../lib/access.ts";
import { answerBlocks, parseChatId, parseEvents } from "../lib/assist.ts";
import { isClaudeHost, returnHost } from "../lib/connector.ts";
import { NO_PROJECT, buildCosmos, hash, overview, planetPosition, project, randomSeries, starColor } from "../lib/cosmos.ts";
import { agentText, agentTone, desktopInvoke, syncMessage } from "../lib/desktop.ts";
import { downloadName, formatSize, kindLabel, previewType, searchLabel } from "../lib/files.ts";
import { ago, plural, sourceColor, sourceLabel } from "../lib/format.ts";
import { PRESETS, SECTIONS, parseSection, presetOf, sectionLabel, toggleRead, toggleWrite } from "../lib/sections.ts";
import { SECTION_IDS } from "../../supabase/functions/_shared/sections.ts";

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
    assert.equal(tabOf("/overview"), "overview");
    assert.equal(tabOf("/graph"), "graph");
    assert.equal(tabOf("/projects/foodflow"), "projects");
    assert.equal(tabOf("/records/11111111-2222-3333-4444-555555555555"), "records");
    assert.equal(tabOf("/new"), "new");
  });

  it("настройки, поиск и управление пользователями в список скрываемых не входят", () => {
    for (const page of ["/settings", "/search", "/admin"]) assert.equal(tabOf(page), null);
    // Главная с полем поиска открыта всегда; похожие адреса за вкладку не принимаются.
    for (const page of ["/", "/overviews", "/drivers", "/newest"]) assert.equal(tabOf(page), null, page);
  });

  it("настройки и управление пользователями открыты только администратору", () => {
    for (const page of ["/settings", "/admin", "/admin/что-то"]) assert.equal(isAdminOnly(page), true);
    for (const page of ["/", "/records", "/search", "/settings-old", "/administrator"]) assert.equal(isAdminOnly(page), false);
  });

  it("закрытый раздел ведёт на первый открытый, а не на настройки", () => {
    const all = TABS.map((tab) => tab.key);
    assert.equal(firstOpen({ isAdmin: false, hidden: [] }), "/overview");
    assert.equal(firstOpen({ isAdmin: false, hidden: ["overview", "graph"] }), "/projects");
    assert.equal(firstOpen({ isAdmin: false, hidden: all }), null);
    assert.equal(firstOpen({ isAdmin: true, hidden: all }), "/settings");
  });

  it("список скрываемых разделов совпадает с тем, что принимает сервер", () => {
    assert.deepEqual(TABS.map((tab) => tab.key), ["overview", "graph", "projects", "records", "drive", "new"]);
    // Тот же список проверяет база (admin_set_tabs) и серверная функция admin.
    const sql = fs.readFileSync(new URL("../../supabase/migrations/0015_drive_tab.sql", import.meta.url), "utf8");
    assert.ok(sql.includes("array['overview', 'graph', 'projects', 'records', 'drive', 'new']"));
    const admin = fs.readFileSync(new URL("../../supabase/functions/admin/index.ts", import.meta.url), "utf8");
    assert.ok(admin.includes('const TABS = ["overview", "graph", "projects", "records", "drive", "new"];'));
  });
});

describe("связь сайта с приложением", () => {
  it("в обычном браузере приложения нет", () => {
    assert.equal(desktopInvoke(undefined), null);
    assert.equal(desktopInvoke({}), null);
  });

  it("находит приложение по любому из двух его входов", () => {
    const invoke = async () => null;
    assert.equal(desktopInvoke({ __TAURI__: { core: { invoke } } }), invoke);
    assert.equal(desktopInvoke({ __TAURI_INTERNALS__: { invoke } }), invoke);
  });

  it("объясняет итог синхронизации", () => {
    const stats = { sent: 0, failed: 0, masked: 0, stopped: null };
    assert.deepEqual(syncMessage(null), { text: "Синхронизация уже идёт.", error: false });
    assert.deepEqual(syncMessage(stats), { text: "Новых сессий нет.", error: false });
    assert.deepEqual(syncMessage({ ...stats, sent: 3, masked: 2 }), { text: "Отправлено: 3. Скрыто секретов: 2.", error: false });
    assert.equal(syncMessage({ ...stats, sent: 1, failed: 2 }).error, true);
    assert.deepEqual(syncMessage({ ...stats, sent: 5, stopped: "Токен отозван." }), { text: "Токен отозван.", error: true });
  });

  it("называет состояние агента словами", () => {
    assert.equal(agentText("connected"), "подключён");
    assert.equal(agentText(""), "не подключён");
    assert.equal(agentText("что-то новое"), "что-то новое");
  });

  it("красит точку агента по его состоянию", () => {
    assert.equal(agentTone("connected"), "ok");
    assert.equal(agentTone("failed"), "warn");
    for (const state of ["", "not_installed", "что-то новое"]) assert.equal(agentTone(state), "", state);
  });
});

describe("страница разрешения доступа", () => {
  it("возвращает только по зашифрованному адресу или в программу на этом же компьютере", () => {
    assert.equal(returnHost("https://claude.ai/api/mcp/auth_callback?code=1"), "claude.ai");
    assert.equal(returnHost("http://localhost:53124/callback"), "localhost:53124");
    assert.equal(returnHost("http://127.0.0.1:8080/cb"), "127.0.0.1:8080");
    for (const bad of ["http://example.com/cb", "javascript:alert(1)", "data:text/html,x", "claude://cb", "не адрес", ""]) {
      assert.equal(returnHost(bad), null, bad);
    }
  });

  it("отличает адрес Claude от похожего на него", () => {
    for (const host of ["claude.ai", "app.claude.com"]) assert.equal(isClaudeHost(host), true, host);
    for (const host of ["claude.ai.example.com", "notclaude.ai", "localhost:53124"]) assert.equal(isClaudeHost(host), false, host);
  });
});

describe("разделы базы", () => {
  it("совпадают с миграцией и со списком на сервере", () => {
    // Названия записаны в трёх местах: в базе, на сервере и на сайте. Расхождение показало бы человеку не тот раздел.
    const sql = fs.readFileSync(new URL("../../supabase/migrations/0014_sections.sql", import.meta.url), "utf8");
    for (const section of SECTIONS) assert.ok(sql.includes(`(${section.id}, '${section.name}')`), section.name);
    assert.deepEqual(SECTIONS.map((section) => section.id), SECTION_IDS);
  });

  it("подписывает раздел номером и названием", () => {
    assert.equal(sectionLabel(1), "01 Компания");
    assert.equal(sectionLabel(10), "10 Входящие");
    assert.equal(sectionLabel(42), "42 Раздел 42");
  });

  it("берёт из адреса только существующий раздел", () => {
    assert.equal(parseSection("3"), 3);
    assert.equal(parseSection("10"), 10);
    for (const bad of [null, "", "0", "11", "3.0", "-1", "3 or 1=1", "003", "abc"]) assert.equal(parseSection(bad), null, String(bad));
  });

  it("открывает раздел только на чтение, а закрытие снимает и право менять", () => {
    const opened = toggleRead([{ id: 9, write: false }], 2);
    assert.deepEqual(opened, [{ id: 2, write: false }, { id: 9, write: false }]);
    assert.deepEqual(toggleRead(toggleWrite(opened, 2), 2), [{ id: 9, write: false }]);
  });

  it("право менять не появляется у закрытого раздела", () => {
    const grants = [{ id: 3, write: false }];
    assert.deepEqual(toggleWrite(grants, 7), grants);
    assert.deepEqual(toggleWrite(grants, 3), [{ id: 3, write: true }]);
  });

  it("узнаёт заготовку независимо от порядка и отличает ручную расстановку", () => {
    assert.equal(presetOf([...PRESETS.developer.grants].reverse()), "developer");
    assert.equal(presetOf(PRESETS.employee.grants), "employee");
    assert.equal(presetOf(toggleWrite(PRESETS.developer.grants, 2)), null);
    assert.equal(presetOf([]), null);
  });

  it("заготовки не открывают финансы, договоры и входящие", () => {
    for (const preset of Object.values(PRESETS)) {
      for (const closed of [1, 7, 8, 10]) assert.equal(preset.grants.some((grant) => grant.id === closed), false);
    }
  });
});

describe("вкладка Google Drive на сайте", () => {
  it("показывает размер по-человечески", () => {
    assert.equal(formatSize(0), "0 Б");
    assert.equal(formatSize(900), "900 Б");
    assert.equal(formatSize(1536), "1,5 КБ");
    assert.equal(formatSize(5 * 1024 * 1024), "5 МБ");
    assert.equal(formatSize(3 * 1024 ** 3), "3 ГБ");
    assert.equal(formatSize(null), "");
  });

  it("в браузере открывает только типы, которые не исполняются", () => {
    for (const ok of ["application/pdf", "image/png", "IMAGE/JPEG", "text/plain; charset=utf-8"]) assert.ok(previewType(ok), ok);
    // HTML и SVG открылись бы с правами нашего сайта, поэтому только скачиваются.
    for (const bad of ["text/html", "image/svg+xml", "application/xhtml+xml", "application/javascript", "", null, undefined]) {
      assert.equal(previewType(bad), null, String(bad));
    }
  });

  it("берёт имя файла из заголовка, а без него оставляет исходное", () => {
    assert.equal(downloadName("attachment; filename=\"x.pdf\"; filename*=UTF-8''%D0%9E%D1%82%D1%87%D1%91%D1%82.pdf", "a"), "Отчёт.pdf");
    assert.equal(downloadName(null, "исходное.txt"), "исходное.txt");
    assert.equal(downloadName("attachment; filename*=UTF-8''%E0%A4%A", "исходное.txt"), "исходное.txt");
  });

  it("подписывает тип строки", () => {
    assert.equal(kindLabel({ kind: "folder", mime: "", name: "Папка" }), "Папка");
    assert.equal(kindLabel({ kind: "google", mime: "application/vnd.google-apps.spreadsheet", name: "Смета" }), "Таблица Google");
    assert.equal(kindLabel({ kind: "file", mime: "application/pdf", name: "Договор.pdf" }), "PDF");
    assert.equal(kindLabel({ kind: "file", mime: "application/octet-stream", name: "без расширения" }), "Файл");
  });
});

describe("отметка поиска у файла", () => {
  it("говорит, находится ли текст файла поиском", () => {
    assert.equal(searchLabel({ status: "indexed", note: null }), "в поиске");
    assert.equal(searchLabel({ status: "pending", note: null }), "ждёт разбора для поиска");
    assert.equal(searchLabel({ status: "failed", note: "drive HTTP 500" }), "прочитать для поиска не удалось");
    assert.equal(searchLabel({ status: "skipped", note: "этот формат для поиска пока не читается" }), "этот формат для поиска пока не читается");
    assert.equal(searchLabel({ status: "skipped", note: null }), "для поиска не читается");
    assert.equal(searchLabel(null), "");
  });
});

describe("ответ ассистента на странице", () => {
  it("разбирает абзацы, списки, выделение и номера материалов", () => {
    const blocks = answerBlocks("Рассрочку запускают в **марте** [2].\n\n- договор подписан [1]\n- оплата за 30 дней\n\n1. Первый шаг\n2. Второй");
    assert.deepEqual(blocks.map((block) => [block.kind, block.lines.length]), [["p", 1], ["ul", 2], ["ol", 2]]);
    assert.deepEqual(blocks[0].lines[0], [
      { kind: "text", text: "Рассрочку запускают в " }, { kind: "bold", text: "марте" }, { kind: "text", text: " " },
      { kind: "cite", n: 2 }, { kind: "text", text: "." },
    ]);
    assert.deepEqual(blocks[1].lines[0].at(-1), { kind: "cite", n: 1 });
  });

  it("теги в ответе остаются текстом", () => {
    const [block] = answerBlocks('<img src=x onerror="alert(1)"> и <script>x</script>');
    assert.deepEqual(block.lines[0], [{ kind: "text", text: '<img src=x onerror="alert(1)"> и <script>x</script>' }]);
  });

  it("соседние строки без пустой между ними — разные абзацы, а не склейка", () => {
    assert.equal(answerBlocks("Первая строка\nВторая строка").length, 2);
    assert.deepEqual(answerBlocks(""), []);
    assert.deepEqual(answerBlocks("## Итог").at(0).lines[0], [{ kind: "bold", text: "Итог" }]);
  });

  it("читает события из потока и ждёт недошедший хвост", () => {
    const first = parseEvents('event: meta\ndata: {"chat_id":"c1","sources":[]}\n\nevent: delta\ndata: {"text":"При');
    assert.deepEqual(first.events, [{ name: "meta", data: { chat_id: "c1", sources: [] } }]);
    const second = parseEvents(first.rest + 'вет"}\n\nevent: done\ndata: {"sources":[]}\n\n');
    assert.deepEqual(second.events.map((event) => event.name), ["delta", "done"]);
    assert.equal(second.events[0].data.text, "Привет");
    assert.equal(second.rest, "");
  });

  it("битое событие пропускает, а не роняет чтение", () => {
    assert.deepEqual(parseEvents("event: delta\ndata: {не json}\n\nevent: x\n\n").events, []);
  });

  it("идентификатор диалога из адреса — только настоящий", () => {
    assert.equal(parseChatId("3F2504E0-4F89-11D3-9A0C-0305E82C3301"), "3f2504e0-4f89-11d3-9a0c-0305e82c3301");
    for (const bad of [null, "", "1", "3f2504e0-4f89-11d3-9a0c-0305e82c3301' or 1=1", "../admin"]) assert.equal(parseChatId(bad), null, String(bad));
  });
});

describe("космическая карта", () => {
  const data = {
    projects: [{ id: "a", name: "Сайт" }, { id: "b", name: "Приложение" }, { id: "c", name: "Пустой" }],
    records: [
      ...Array.from({ length: 14 }, (_, i) => ({ id: `a${i}`, title: `Запись ${i}`, source: "claude_code", project_id: "a", at: `2026-11-${String(10 + i)}T10:00:00Z`, keywords: ["Сайт", i < 2 ? "оплата" : `тема${i}`] })),
      { id: "b0", title: "Экран входа", source: "codex", project_id: "b", at: "2026-11-20T10:00:00Z", keywords: ["оплата", " Оплата "] },
      { id: "n0", title: "Без проекта", source: "manual", project_id: null, at: "2026-11-21T10:00:00Z", keywords: [] },
      { id: "x0", title: "Проект удалён", source: "manual", project_id: "zzz", at: "2026-11-22T10:00:00Z", keywords: [] },
    ],
  };
  const cosmos = buildCosmos(data);

  it("проекты становятся звёздами, записи — планетами; пустой проект звезды не даёт", () => {
    assert.deepEqual(cosmos.stars.map((star) => [star.label, star.count]), [["Сайт", 14], ["Приложение", 1], [NO_PROJECT, 2]]);
    assert.equal(cosmos.planets.length, data.records.length);
    assert.equal(cosmos.stars[0].pos.every((value) => value === 0), true, "самый большой проект стоит в центре");
  });

  it("карта не перетасовывается: те же данные дают ту же сцену", () => {
    assert.deepEqual(buildCosmos(data).stars, cosmos.stars);
    assert.deepEqual(buildCosmos({ ...data, records: [...data.records].reverse() }).planets.map((p) => [p.id, p.orbit, p.phase]).sort(),
      cosmos.planets.map((p) => [p.id, p.orbit, p.phase]).sort());
  });

  it("планета всегда на своей орбите, а дальние идут медленнее", () => {
    for (const planet of cosmos.planets) {
      const star = cosmos.stars[planet.star];
      for (const seconds of [0, 17, 400]) {
        const at = planetPosition(planet, star, seconds);
        const distance = Math.hypot(at[0] - star.pos[0], at[1] - star.pos[1], at[2] - star.pos[2]);
        assert.ok(Math.abs(distance - planet.orbit) < 1e-6, planet.id);
      }
    }
    const [near, far] = [cosmos.stars[0].orbits[0], cosmos.stars[0].orbits.at(-1)];
    const speed = (orbit) => cosmos.planets.find((p) => p.star === 0 && p.orbit === orbit).speed;
    assert.ok(speed(near) > speed(far));
  });

  it("планеты одной орбиты не слипаются в одну точку", () => {
    const sameRing = cosmos.planets.filter((p) => p.star === 0 && p.orbit === cosmos.stars[0].orbits[0]);
    assert.equal(sameRing.length, 2);
    assert.ok(Math.abs(sameRing[0].phase - sameRing[1].phase) > 1);
  });

  it("системы не налезают друг на друга", () => {
    for (let i = 0; i < cosmos.stars.length; i += 1) {
      for (let j = i + 1; j < cosmos.stars.length; j += 1) {
        const [a, b] = [cosmos.stars[i], cosmos.stars[j]];
        assert.ok(Math.hypot(a.pos[0] - b.pos[0], a.pos[2] - b.pos[2]) > a.system + b.system, `${a.label} и ${b.label}`);
      }
    }
  });

  it("общие ключевые слова связывают планеты, слишком частое слово — нет", () => {
    const names = (id) => (cosmos.links.get(id) ?? []).map((link) => link.id).sort();
    assert.deepEqual(names("r:b0"), ["r:a0", "r:a1"]);
    assert.deepEqual(cosmos.links.get("r:b0")[0].words, ["оплата"]);
    // «сайт» стоит у 14 записей из 17: по нему связалось бы всё со всем.
    assert.equal(names("r:a5").length, 0);
  });

  it("центр вида попадает в центр экрана, а то, что позади камеры, не рисуется", () => {
    const camera = overview(cosmos);
    const centre = project(cosmos.center, camera, 800, 600);
    assert.deepEqual([Math.round(centre.x), Math.round(centre.y)], [400, 300]);
    assert.equal(project(cosmos.center, { ...camera, distance: 0 }, 800, 600), null);
    const closer = project(cosmos.center, { ...camera, distance: camera.distance / 2 }, 800, 600);
    assert.ok(closer.scale > centre.scale);
  });

  it("общий вид вмещает все системы, даже когда их две", () => {
    const pair = buildCosmos({ projects: [{ id: "a", name: "Сайт" }], records: [
      { id: "a0", title: "x", source: "codex", project_id: "a", at: "2026-11-20T10:00:00Z", keywords: [] },
      { id: "n0", title: "y", source: "manual", project_id: null, at: "2026-11-21T10:00:00Z", keywords: [] },
    ] });
    // Середина лежит между двумя звёздами, а не на первой из них.
    assert.ok(Math.hypot(...pair.center) > 1);
    for (const star of pair.stars) {
      assert.ok(Math.hypot(star.pos[0] - pair.center[0], star.pos[1] - pair.center[1], star.pos[2] - pair.center[2]) + star.system <= pair.extent + 1e-9);
      const at = project(star.pos, overview(pair), 800, 600);
      assert.ok(at && at.x > 0 && at.x < 800 && at.y > 0 && at.y < 600, star.label);
    }
  });

  it("цвет звезды постоянен, у записей без проекта он свой", () => {
    assert.match(starColor(cosmos.stars[0]), /^#[0-9a-f]{6}$/);
    assert.equal(starColor(cosmos.stars[0]), starColor(buildCosmos(data).stars[0]));
    assert.equal(starColor(cosmos.stars[2]), "#9aa0b4");
    assert.ok(hash("a") !== hash("b") && hash("a") === hash("a") && hash("a") >= 0 && hash("a") < 1);
    const [first, second] = [randomSeries(7), randomSeries(7)];
    const values = Array.from({ length: 2000 }, () => first());
    assert.deepEqual(values.slice(0, 5), Array.from({ length: 5 }, () => second()), "ряд повторяется при том же начале");
    assert.ok(values.every((value) => value >= 0 && value < 1));
    // Ряд ложится ровно: в каждой четверти отрезка примерно четверть значений.
    for (let quarter = 0; quarter < 4; quarter += 1) {
      const share = values.filter((value) => Math.floor(value * 4) === quarter).length / values.length;
      assert.ok(share > 0.2 && share < 0.3, `четверть ${quarter}: ${share}`);
    }
  });
});
