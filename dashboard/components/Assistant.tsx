"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { firstOpen, useAccess } from "@/lib/access";
import { type Block, type ChatMessage, type ChatSource, answerBlocks, parseChatId } from "@/lib/assist";
import { ask } from "@/lib/assistApi";
import { ago, sourceLabel } from "@/lib/format";
import { sectionLabel } from "@/lib/sections";
import { supabase } from "@/lib/supabase";
import AskBox from "./AskBox";
import { Mark } from "./Icon";

type Recent = { id: string; title: string; updated_at: string };

// Ответ ассистента: абзацы, списки и номера материалов, которые ведут на саму запись.
function Answer({ text, sources }: { text: string; sources: ChatSource[] }) {
  const byNumber = new Map(sources.map((source) => [source.n, source]));
  const line = (parts: Block["lines"][number]) => parts.map((part, i) => {
    if (part.kind !== "cite") return part.kind === "bold" ? <strong key={i}>{part.text}</strong> : <span key={i}>{part.text}</span>;
    const source = byNumber.get(part.n);
    return source
      ? <Link key={i} href={`/records/${source.id}`} className="cite" title={source.title}>{part.n}</Link>
      : <span key={i} className="cite">{part.n}</span>;
  });
  return (
    <>
      {answerBlocks(text).map((block, i) => {
        if (block.kind === "ul") return <ul key={i} className="atoms">{block.lines.map((parts, j) => <li key={j}>{line(parts)}</li>)}</ul>;
        if (block.kind === "ol") return <ol key={i} className="atoms">{block.lines.map((parts, j) => <li key={j}>{line(parts)}</li>)}</ol>;
        return <p key={i}>{line(block.lines[0])}</p>;
      })}
    </>
  );
}

function Sources({ sources }: { sources: ChatSource[] }) {
  if (sources.length === 0) return null;
  return (
    <ol className="sources" aria-label="Источники">
      {sources.map((source) => (
        <li key={source.n}>
          <span className="cite">{source.n}</span>
          <Link href={`/records/${source.id}`}>{source.title}</Link>
          <span className="muted small">
            {sourceLabel(source.source)}{source.section_id !== null ? `, ${sectionLabel(source.section_id)}` : ""}
          </span>
        </li>
      ))}
    </ol>
  );
}

export default function Assistant() {
  const access = useAccess();
  const router = useRouter();
  const param = parseChatId(useSearchParams().get("chat"));
  const [chatId, setChatId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [recent, setRecent] = useState<Recent[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  // Диалог, который мы только что завели сами: его реплики уже на экране, перечитывать их из базы не нужно.
  const own = useRef<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  // Поиск открывает записи, поэтому ассистент скрывается вместе с ними.
  const canAsk = !access.hidden.includes("records");

  useEffect(() => {
    if (param !== null && param === own.current) return;
    own.current = null;
    setChatId(param);
    setMessages([]);
    setError("");
    if (!param) {
      let alive = true;
      supabase.from("chats").select("id, title, updated_at").order("updated_at", { ascending: false }).limit(8)
        .then((result) => alive && setRecent((result.data as Recent[] | null) ?? []));
      return () => { alive = false; };
    }
    let alive = true;
    setLoading(true);
    supabase.from("chat_messages").select("id, role, content, sources").eq("chat_id", param).order("id")
      .then((result) => {
        if (!alive) return;
        setLoading(false);
        if (result.error || !result.data?.length) {
          setError("Такого диалога нет или он удалён.");
          return;
        }
        setMessages(result.data.map((row) => ({
          key: String(row.id), role: row.role as ChatMessage["role"], content: row.content as string,
          sources: (row.sources as ChatSource[]) ?? [],
        })));
      });
    return () => { alive = false; };
  }, [param]);

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [messages]);

  async function send(text: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    const stamp = Date.now();
    const answerKey = `a${stamp}`;
    setMessages((all) => [
      ...all,
      { key: `q${stamp}`, role: "user", content: text, sources: [] },
      { key: answerKey, role: "assistant", content: "", sources: [], pending: true },
    ]);
    const patch = (change: (message: ChatMessage) => ChatMessage) =>
      setMessages((all) => all.map((message) => (message.key === answerKey ? change(message) : message)));
    try {
      await ask(chatId, text, {
        onMeta: (id, sources) => {
          patch((message) => ({ ...message, sources }));
          if (id !== chatId) {
            own.current = id;
            setChatId(id);
            router.replace(`/?chat=${id}`, { scroll: false });
          }
        },
        onDelta: (piece) => patch((message) => ({ ...message, content: message.content + piece })),
        onDone: (sources) => patch((message) => ({ ...message, sources, pending: false })),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Ответить не получилось.");
      // Пустую заготовку ответа убираем, начатый ответ оставляем как есть.
      setMessages((all) => all.filter((message) => message.key !== answerKey || message.content)
        .map((message) => (message.key === answerKey ? { ...message, pending: false } : message)));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!chatId || !window.confirm("Удалить этот диалог? Вернуть его будет нельзя.")) return;
    const result = await supabase.from("chats").delete().eq("id", chatId).select("id");
    if (result.error || !result.data?.length) {
      setError("Удалить диалог не получилось.");
      return;
    }
    own.current = null;
    router.push("/");
  }

  if (!canAsk) {
    const open = firstOpen(access);
    return (
      <div className="home">
        <h1 className="home-brand"><Mark size={40} />SBRezat</h1>
        <p className="muted home-hint">
          Ассистент и поиск для вашей учётной записи скрыты.{" "}
          {open && <Link href={open}>Перейти к доступному разделу</Link>}
        </p>
      </div>
    );
  }

  // Новый диалог: знак, большое поле и недавние диалоги.
  if (!chatId && messages.length === 0) {
    return (
      <div className="home">
        <h1 className="home-brand"><Mark size={40} />SBRezat</h1>
        <AskBox onSubmit={send} disabled={busy} placeholder="Спросите о работе компании" label="Вопрос ассистенту" />
        <p className="muted small home-hint">
          Ассистент отвечает только по материалам базы и показывает, на что опирался. Видит он то же, что и вы.
        </p>
        <p className="note error" role="status" style={{ textAlign: "center" }}>{error}</p>
        {recent && recent.length > 0 && (
          <>
            <h2>Недавние диалоги</h2>
            <ul className="rows">
              {recent.map((chat) => (
                <li key={chat.id}>
                  <Link href={`/?chat=${chat.id}`} className="rowlink">
                    <div className="row-title ellipsis">{chat.title}</div>
                    <div className="row-meta"><span>{ago(chat.updated_at)}</span></div>
                  </Link>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="chat">
      <div className="chat-head">
        <Link href="/" className="small">Новый диалог</Link>
        {chatId && !busy && <button type="button" className="quiet small danger" onClick={remove}>Удалить диалог</button>}
      </div>
      {loading && <p className="muted">Загружаю диалог…</p>}
      <div className="chat-log" aria-live="polite">
        {messages.map((message) => (message.role === "user" ? (
          <div key={message.key} className="msg user">{message.content}</div>
        ) : (
          <div key={message.key} className="msg bot">
            {message.content
              ? <Answer text={message.content} sources={message.sources} />
              : <p className="muted">Ищу в базе…</p>}
            {!message.pending && <Sources sources={message.sources} />}
          </div>
        )))}
      </div>
      <p className="note error" role="status">{error}</p>
      <div ref={end} />
      <div className="chat-foot">
        <AskBox compact onSubmit={send} disabled={busy || loading} placeholder="Уточните или спросите ещё" label="Вопрос ассистенту" />
      </div>
    </div>
  );
}
