// Ассистент на сайте: то, что не зависит от сети.

export type ChatSource = { n: number; id: string; title: string; source: string; section_id: number | null; at: string | null };
export type ChatMessage = { key: string; role: "user" | "assistant"; content: string; sources: ChatSource[]; pending?: boolean };

// Кусочек строки ответа: обычный текст, выделение или ссылка на материал по номеру.
export type Inline = { kind: "text" | "bold"; text: string } | { kind: "cite"; n: number };
export type Block = { kind: "p" | "ul" | "ol"; lines: Inline[][] };

function inline(line: string): Inline[] {
  const out: Inline[] = [];
  // **выделение** и [3]; всё остальное остаётся текстом как есть.
  const pattern = /\*\*([^*\n]+)\*\*|\[(\d{1,2})\]/g;
  let last = 0;
  for (const match of line.matchAll(pattern)) {
    if (match.index > last) out.push({ kind: "text", text: line.slice(last, match.index) });
    if (match[1] !== undefined) out.push({ kind: "bold", text: match[1] });
    else out.push({ kind: "cite", n: Number(match[2]) });
    last = match.index + match[0].length;
  }
  if (last < line.length) out.push({ kind: "text", text: line.slice(last) });
  return out;
}

// Разбирает ответ модели на абзацы и списки. Разметка не превращается в HTML: страница рисует эти блоки сама,
// поэтому текст ответа не может вставить на страницу ни тег, ни скрипт.
export function answerBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line) {
      // Пустая строка закрывает текущий блок: следующая строка начнёт новый.
      if (blocks.length > 0 && blocks[blocks.length - 1].lines.length > 0) blocks.push({ kind: "p", lines: [] });
      continue;
    }
    const bullet = /^[-*•]\s+(.*)$/.exec(line);
    const numbered = /^\d{1,2}[.)]\s+(.*)$/.exec(line);
    const heading = /^#{1,4}\s+(.*)$/.exec(line);
    const kind = bullet ? "ul" : numbered ? "ol" : "p";
    const content = heading ? [{ kind: "bold" as const, text: heading[1] }] : inline(bullet?.[1] ?? numbered?.[1] ?? line);
    const current = blocks[blocks.length - 1];
    if (current && current.kind === kind && (kind !== "p" || current.lines.length === 0)) current.lines.push(content);
    else if (current && current.lines.length === 0) {
      current.kind = kind;
      current.lines.push(content);
    } else blocks.push({ kind, lines: [content] });
  }
  return blocks.filter((block) => block.lines.length > 0);
}

// События из потока ответа сервера: «event: имя» и «data: json», разделённые пустой строкой.
export function parseEvents(buffer: string): { events: { name: string; data: Record<string, unknown> }[]; rest: string } {
  const parts = buffer.split("\n\n");
  const rest = parts.pop() ?? "";
  const events: { name: string; data: Record<string, unknown> }[] = [];
  for (const part of parts) {
    const name = /^event:\s*(.+)$/m.exec(part)?.[1]?.trim();
    const data = /^data:\s*(.+)$/m.exec(part)?.[1];
    if (!name || !data) continue;
    try {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === "object") events.push({ name, data: parsed });
    } catch {
      // Оборванное событие пропускается.
    }
  }
  return { events, rest };
}

// Идентификатор диалога из адреса страницы.
export function parseChatId(value: string | null | undefined): string | null {
  return value && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : null;
}
