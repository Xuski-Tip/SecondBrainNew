// Превращение записи в файл Markdown для Google Drive. Без обращений к Deno и к сети: проверяется тестами.

export type ExportDoc = {
  doc_id: string; title: string; content: string; source: string; at: string; file_id: string | null;
  project_id: string | null; project_name: string | null; project_folder: string | null;
  summary: string | null; questions: string[] | null; keywords: string[] | null;
  atoms: { kind: string; content: string }[];
};

const SITE = "https://second-brain-tau-three.vercel.app";
const SOURCE_LABEL: Record<string, string> = {
  claude_code: "Claude Code", codex: "Codex", agent: "Заметка агента", manual: "Заметка", github: "GitHub",
};
const KIND_TITLE: Record<string, string> = { decision: "Решения", task: "Задачи", fix: "Исправления" };

// Имя файла или папки: без символов, запрещённых в Windows, чтобы папку можно было синхронизировать на диск.
export const safeName = (name: string) =>
  name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "Без названия";

export const fileName = (doc: Pick<ExportDoc, "at" | "title">) => `${doc.at.slice(0, 10)} ${safeName(doc.title)}.md`;

export function toMarkdown(doc: ExportDoc): string {
  const yaml = (value: string) => JSON.stringify(value);
  const lines = [
    "---",
    `title: ${yaml(doc.title)}`,
    `project: ${yaml(doc.project_name ?? "")}`,
    `source: ${yaml(SOURCE_LABEL[doc.source] ?? doc.source)}`,
    `date: ${doc.at.slice(0, 10)}`,
    `record: ${SITE}/records/${doc.doc_id}`,
    "---",
    "",
    `# ${doc.title}`,
    "",
  ];
  if (doc.summary) lines.push("## Кратко", "", doc.summary, "");
  if (doc.keywords?.length) lines.push("## Ключевые слова", "", doc.keywords.join(", "), "");
  if (doc.questions?.length) lines.push("## На какие вопросы отвечает", "", ...doc.questions.map((q) => `- ${q}`), "");
  for (const kind of ["decision", "task", "fix"]) {
    const items = doc.atoms.filter((atom) => atom.kind === kind);
    if (items.length) lines.push(`## ${KIND_TITLE[kind]}`, "", ...items.map((atom) => `- ${atom.content}`), "");
  }
  lines.push("## Полный текст", "", doc.content, "");
  return lines.join("\n");
}
