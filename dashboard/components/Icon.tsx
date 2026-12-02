import type { ReactNode } from "react";

// Значки меню: одна сетка 24×24 и одна толщина линии, цвет берётся у текста.
const PATHS: Record<string, ReactNode> = {
  spark: <path d="M12 3.5l1.9 5.1 5.1 1.9-5.1 1.9L12 17.5l-1.9-5.1L5 10.5l5.1-1.9zM18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z" />,
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m20 20-4.4-4.4" />
    </>
  ),
  overview: <path d="M4.5 19.5V10M10 19.5V4.5M15.5 19.5v-7M21 19.5H3" />,
  graph: (
    <>
      <circle cx="6" cy="7" r="2.3" />
      <circle cx="18" cy="7" r="2.3" />
      <circle cx="12" cy="18" r="2.3" />
      <path d="M8.3 7h7.4M7.1 9l3.8 7M16.9 9l-3.8 7" />
    </>
  ),
  projects: <path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2V17.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />,
  records: <path d="M8.5 6.5H20M8.5 12H20M8.5 17.5H20M4 6.5h.01M4 12h.01M4 17.5h.01" />,
  new: <path d="M12 5H6.5a2 2 0 0 0-2 2v10.5a2 2 0 0 0 2 2H17a2 2 0 0 0 2-2V12M17.5 3.8l2.7 2.7-8 8-3.2.5.5-3.2z" />,
  settings: <path d="M9 3v4M15 3v4M6.5 7h11v4a5.5 5.5 0 0 1-11 0zM12 16.5V21" />,
  admin: (
    <>
      <circle cx="9" cy="7.5" r="3.5" />
      <path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.3a3.5 3.5 0 0 1 0 6.4M18 14.2a6.5 6.5 0 0 1 3.5 5.8" />
    </>
  ),
  drive: <path d="M9 4h6l6 10.5-3 5.5H6l-3-5.5zM9 4l6 10.5M15 4 9 14.5M3 14.5h18" />,
  file: <path d="M7 3.5h7l4.5 4.5v10.5a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2zM14 3.5V8h4.5" />,
  link: <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />,
  up: <path d="M12 19V5M5.5 11.5 12 5l6.5 6.5" />,
  out: <path d="M14 4h3.5a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H14M10 16l-4-4 4-4M6 12h9" />,
};

export function Icon({ name, size = 18 }: { name: string; size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {PATHS[name] ?? null}
    </svg>
  );
}

// Знак SBRezat: квадрат, разрезанный по диагонали.
export function Mark({ size = 22 }: { size?: number }) {
  return (
    <svg className="mark" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" stroke="currentColor"
      strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 5h11L5 16z" />
      <path d="M19 8v11H8z" opacity="0.55" />
    </svg>
  );
}
