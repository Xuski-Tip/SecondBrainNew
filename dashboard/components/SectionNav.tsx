"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { parseSection, sectionName, sectionNumber } from "@/lib/sections";

// Открытые человеку разделы общей базы. Ссылка ведёт в список записей с отбором по разделу.
export default function SectionNav({ sections }: { sections: number[] }) {
  const pathname = usePathname();
  const chosen = parseSection(useSearchParams().get("section"));
  const current = pathname === "/records" ? chosen : null;

  return (
    <>
      <span className="nav-title" id="nav-sections">Разделы</span>
      {sections.map((id) => (
        <Link key={id} href={`/records?section=${id}`} className="section" aria-current={current === id ? "page" : undefined}>
          <span className="num" aria-hidden="true">{sectionNumber(id)}</span>{sectionName(id)}
        </Link>
      ))}
    </>
  );
}
