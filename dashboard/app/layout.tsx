import type { Metadata } from "next";
import { Golos_Text } from "next/font/google";
import type { ReactNode } from "react";
import Shell from "@/components/Shell";
import "./globals.css";

const golos = Golos_Text({ subsets: ["cyrillic", "latin"], weight: ["400", "500", "600", "700"], display: "swap" });

export const metadata: Metadata = {
  title: "Второй мозг",
  description: "Общая память команды: сессии, решения и задачи по всем проектам.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="ru">
      <body className={golos.className}>
        <Shell>{children}</Shell>
      </body>
    </html>
  );
}
