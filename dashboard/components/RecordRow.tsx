import Link from "next/link";
import { formatDateTime, sourceColor, sourceLabel } from "@/lib/format";
import { sectionLabel } from "@/lib/sections";

export type RecordItem = {
  id: string;
  title: string;
  source: string;
  at: string | null;
  project?: string | null;
  section?: number | null;
  summary?: string | null;
  text?: string | null;
};

export default function RecordRow({ item }: { item: RecordItem }) {
  return (
    <li>
      <Link href={`/records/${item.id}`} className="rowlink">
        <div className="row-title">{item.title}</div>
        <div className="row-meta">
          <span><span className="dot" style={{ background: sourceColor(item.source) }} />{sourceLabel(item.source)}</span>
          {item.section != null && <span>{sectionLabel(item.section)}</span>}
          {item.project && <span>{item.project}</span>}
          <span>{formatDateTime(item.at)}</span>
        </div>
        {(item.summary || item.text) && <div className="row-text">{item.summary || item.text}</div>}
      </Link>
    </li>
  );
}
