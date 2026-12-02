"use client";

import Link from "next/link";
import AskBox from "@/components/AskBox";
import { Mark } from "@/components/Icon";
import { firstOpen, useAccess } from "@/lib/access";

// Главная: только знак и поле вопроса. Сводка по базе живёт на вкладке «Обзор».
export default function HomePage() {
  const access = useAccess();
  // Поиск открывает записи, поэтому скрывается вместе с ними.
  const canSearch = !access.hidden.includes("records");
  const open = firstOpen(access);

  return (
    <div className="home">
      <h1 className="home-brand"><Mark size={40} />SBRezat</h1>
      {canSearch ? (
        <>
          <AskBox />
          <p className="muted small home-hint">Ищет по записям сессий, заметкам и файлам с диска. Свежее стоит выше.</p>
        </>
      ) : (
        <p className="muted home-hint">
          Поиск по базе для вашей учётной записи скрыт.{" "}
          {open && <Link href={open}>Перейти к доступному разделу</Link>}
        </p>
      )}
    </div>
  );
}
