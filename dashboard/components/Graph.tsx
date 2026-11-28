"use client";

import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from "d3-force";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { SOURCES, formatDate, plural, sourceLabel } from "@/lib/format";

export type GraphData = {
  records: { id: string; title: string; source: string; project_id: string | null; at: string; keywords: string[] }[];
  projects: { id: string; name: string }[];
};

type Node = {
  id: string;
  kind: "project" | "record" | "keyword";
  label: string;
  r: number;
  source?: string;
  at?: string;
  x: number;
  y: number;
};
type Edge = { source: string; target: string; kind: "project" | "keyword" };

const MAX_KEYWORDS = 40;

// Узлы: проекты, записи и ключевые слова, которые встречаются минимум в двух записях —
// именно они связывают записи из разных проектов.
function build(data: GraphData) {
  const nodes: Node[] = [];
  const edges: Edge[] = [];
  const counts = new Map<string, number>();
  for (const record of data.records) if (record.project_id) counts.set(record.project_id, (counts.get(record.project_id) ?? 0) + 1);

  for (const project of data.projects) {
    nodes.push({ id: `p:${project.id}`, kind: "project", label: project.name, r: 10 + Math.min(12, Math.sqrt(counts.get(project.id) ?? 1) * 3), x: 0, y: 0 });
  }
  const keywordUse = new Map<string, string[]>();
  for (const record of data.records) {
    nodes.push({ id: `r:${record.id}`, kind: "record", label: record.title, r: 6, source: record.source, at: record.at, x: 0, y: 0 });
    if (record.project_id) edges.push({ source: `r:${record.id}`, target: `p:${record.project_id}`, kind: "project" });
    for (const word of new Set(record.keywords.map((w) => w.trim().toLowerCase()).filter(Boolean))) {
      if (!keywordUse.has(word)) keywordUse.set(word, []);
      keywordUse.get(word)!.push(record.id);
    }
  }
  const shared = [...keywordUse].filter(([, ids]) => ids.length >= 2).sort((a, b) => b[1].length - a[1].length).slice(0, MAX_KEYWORDS);
  for (const [word, ids] of shared) {
    nodes.push({ id: `k:${word}`, kind: "keyword", label: word, r: 4 + Math.min(6, ids.length), x: 0, y: 0 });
    for (const id of ids) edges.push({ source: `r:${id}`, target: `k:${word}`, kind: "keyword" });
  }

  // Раскладка считается один раз, без анимации: граф сразу стоит на месте.
  const simulation = forceSimulation(nodes as never[])
    .force("link", forceLink(edges.map((e) => ({ ...e })) as never[]).id((d) => (d as Node).id)
      .distance((l) => ((l as Edge).kind === "project" ? 48 : 110)).strength((l) => ((l as Edge).kind === "project" ? 0.8 : 0.06)))
    .force("charge", forceManyBody().strength(-260))
    // Слабое притяжение к центру держит несвязанные группы рядом, не давая им разлететься.
    .force("x", forceX(0).strength(0.07))
    .force("y", forceY(0).strength(0.07))
    .force("collide", forceCollide((d) => (d as Node).r + 14))
    .stop();
  simulation.tick(300);
  return { nodes, edges, byId: new Map(nodes.map((node) => [node.id, node])) };
}

export default function Graph({ data }: { data: GraphData }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const view = useRef({ x: 0, y: 0, k: 1, ready: false });
  const hoverRef = useRef<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const graph = useMemo(() => build(data), [data]);

  const neighbours = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const edge of graph.edges) {
      if (!map.has(edge.source)) map.set(edge.source, new Set());
      if (!map.has(edge.target)) map.set(edge.target, new Set());
      map.get(edge.source)!.add(edge.target);
      map.get(edge.target)!.add(edge.source);
    }
    return map;
  }, [graph]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

    function draw() {
      const ratio = window.devicePixelRatio || 1;
      const width = canvas!.clientWidth;
      const height = canvas!.clientHeight;
      if (canvas!.width !== Math.round(width * ratio) || canvas!.height !== Math.round(height * ratio)) {
        canvas!.width = Math.round(width * ratio);
        canvas!.height = Math.round(height * ratio);
      }
      const v = view.current;
      if (!v.ready) {
        // Первый показ: вписываем весь граф в окно.
        const extent = Math.max(60, ...graph.nodes.map((n) => Math.max(Math.abs(n.x), Math.abs(n.y)) + n.r));
        v.k = Math.min(2, Math.min(width, height) / (extent * 2.2));
        v.x = width / 2;
        v.y = height / 2;
        v.ready = true;
      }
      const ink = css("--ink");
      const muted = css("--muted");
      const rule = css("--rule");
      const surface = css("--surface");
      const focus = hoverRef.current ?? selected;
      const near = focus ? neighbours.get(focus) ?? new Set<string>() : null;
      const lit = (id: string) => !focus || id === focus || near!.has(id);

      context!.setTransform(ratio, 0, 0, ratio, 0, 0);
      context!.clearRect(0, 0, width, height);
      context!.translate(v.x, v.y);
      context!.scale(v.k, v.k);

      context!.lineWidth = 1 / v.k;
      for (const edge of graph.edges) {
        const a = graph.byId.get(edge.source)!;
        const b = graph.byId.get(edge.target)!;
        const active = focus && (edge.source === focus || edge.target === focus);
        context!.globalAlpha = focus ? (active ? 0.9 : 0.12) : edge.kind === "project" ? 0.7 : 0.35;
        context!.strokeStyle = active ? ink : rule;
        context!.beginPath();
        context!.moveTo(a.x, a.y);
        context!.lineTo(b.x, b.y);
        context!.stroke();
      }

      for (const node of graph.nodes) {
        context!.globalAlpha = lit(node.id) ? 1 : 0.2;
        context!.beginPath();
        context!.arc(node.x, node.y, node.r, 0, Math.PI * 2);
        if (node.kind === "keyword") {
          context!.fillStyle = surface;
          context!.fill();
          context!.strokeStyle = muted;
          context!.lineWidth = 1.5 / v.k;
          context!.stroke();
        } else {
          context!.fillStyle = node.kind === "project" ? ink : css(SOURCES[node.source ?? ""] ? `--series-${SOURCES[node.source!].slot}` : "--series-other");
          context!.fill();
          // Кольцо цвета поверхности отделяет узел от линий и соседей.
          context!.strokeStyle = surface;
          context!.lineWidth = 2 / v.k;
          context!.stroke();
        }
        if (node.id === selected) {
          context!.beginPath();
          context!.arc(node.x, node.y, node.r + 4 / v.k, 0, Math.PI * 2);
          context!.strokeStyle = css("--accent");
          context!.lineWidth = 2 / v.k;
          context!.stroke();
        }
      }

      context!.font = `${12 / v.k}px ${getComputedStyle(document.body).fontFamily}`;
      context!.textBaseline = "middle";
      for (const node of graph.nodes) {
        const show = node.kind === "project" || node.id === focus || (near?.has(node.id) ?? false)
          || (node.kind === "keyword" && v.k > 1.1) || v.k > 2.2;
        if (!show) continue;
        context!.globalAlpha = lit(node.id) ? 1 : 0.25;
        context!.fillStyle = node.kind === "project" ? ink : muted;
        const label = node.label.length > 42 ? `${node.label.slice(0, 40)}…` : node.label;
        context!.fillText(label, node.x + node.r + 4 / v.k, node.y);
      }
      context!.globalAlpha = 1;
    }

    const toWorld = (event: PointerEvent | WheelEvent) => {
      const rect = canvas.getBoundingClientRect();
      const v = view.current;
      return { sx: event.clientX - rect.left, sy: event.clientY - rect.top, x: (event.clientX - rect.left - v.x) / v.k, y: (event.clientY - rect.top - v.y) / v.k };
    };
    const hit = (x: number, y: number) => {
      let best: Node | null = null;
      let bestDistance = Infinity;
      for (const node of graph.nodes) {
        const distance = Math.hypot(node.x - x, node.y - y) - node.r;
        // Область попадания шире самого узла: мелкие точки иначе не поймать.
        if (distance < 6 / view.current.k && distance < bestDistance) {
          best = node;
          bestDistance = distance;
        }
      }
      return best;
    };

    let drag: { sx: number; sy: number; moved: boolean } | null = null;
    const onDown = (event: PointerEvent) => {
      const p = toWorld(event);
      drag = { sx: p.sx, sy: p.sy, moved: false };
      canvas.setPointerCapture(event.pointerId);
    };
    const onMove = (event: PointerEvent) => {
      const p = toWorld(event);
      if (drag) {
        const dx = p.sx - drag.sx;
        const dy = p.sy - drag.sy;
        if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
        view.current.x += dx;
        view.current.y += dy;
        drag.sx = p.sx;
        drag.sy = p.sy;
        draw();
        return;
      }
      const node = hit(p.x, p.y);
      const id = node?.id ?? null;
      if (id !== hoverRef.current) {
        hoverRef.current = id;
        canvas.style.cursor = id ? "pointer" : "grab";
        draw();
      }
    };
    const onUp = (event: PointerEvent) => {
      if (drag && !drag.moved) {
        const p = toWorld(event);
        setSelected(hit(p.x, p.y)?.id ?? null);
      }
      drag = null;
    };
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const p = toWorld(event);
      const v = view.current;
      const k = Math.min(6, Math.max(0.2, v.k * (event.deltaY < 0 ? 1.15 : 1 / 1.15)));
      v.x = p.sx - p.x * k;
      v.y = p.sy - p.y * k;
      v.k = k;
      draw();
    };
    const onLeave = () => {
      if (hoverRef.current) {
        hoverRef.current = null;
        draw();
      }
    };

    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointerleave", onLeave);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    const scheme = window.matchMedia("(prefers-color-scheme: dark)");
    scheme.addEventListener("change", draw);
    draw();
    return () => {
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.removeEventListener("wheel", onWheel);
      observer.disconnect();
      scheme.removeEventListener("change", draw);
    };
  }, [graph, neighbours, selected]);

  const node = selected ? graph.byId.get(selected) ?? null : null;
  const linked = node ? [...(neighbours.get(node.id) ?? [])].map((id) => graph.byId.get(id)!).filter(Boolean) : [];
  const linkedRecords = linked.filter((n) => n.kind === "record");
  const sources = [...new Set(data.records.map((r) => r.source))].sort((a, b) => (SOURCES[a]?.slot ?? 99) - (SOURCES[b]?.slot ?? 99));

  return (
    <div className="graph-wrap">
      <div>
        <canvas ref={canvasRef} className="graph-canvas" aria-label="Граф связей между проектами, записями и ключевыми словами" />
        <ul className="legend">
          <li><span className="dot" style={{ background: "var(--ink)", borderRadius: "50%" }} />проект</li>
          {sources.map((source) => (
            <li key={source}><span className="dot" style={{ background: SOURCES[source] ? `var(--series-${SOURCES[source].slot})` : "var(--series-other)", borderRadius: "50%" }} />{sourceLabel(source)}</li>
          ))}
          <li><span className="dot" style={{ border: "1.5px solid var(--muted)", borderRadius: "50%" }} />общее ключевое слово</li>
        </ul>
        <p className="muted small">Колесо мыши — масштаб, перетаскивание — сдвиг, щелчок по узлу — подробности.</p>
      </div>

      <aside className="plain" aria-live="polite">
        {!node && <p className="muted" style={{ margin: 0 }}>Выберите узел на графе, чтобы увидеть, с чем он связан.</p>}
        {node?.kind === "project" && (
          <>
            <h3 style={{ marginTop: 0 }}>{node.label}</h3>
            <p className="muted small">Проект, {plural(linkedRecords.length, "запись", "записи", "записей")} на графе.</p>
            <p><Link href={`/projects/${encodeURIComponent(node.label)}`}>Открыть проект</Link></p>
          </>
        )}
        {node?.kind === "record" && (
          <>
            <h3 style={{ marginTop: 0 }}>{node.label}</h3>
            <p className="muted small">{sourceLabel(node.source ?? "")}, {formatDate(node.at)}</p>
            <p><Link href={`/records/${node.id.slice(2)}`}>Открыть запись</Link></p>
            {linked.filter((n) => n.kind === "keyword").length > 0 && (
              <ul className="tags">{linked.filter((n) => n.kind === "keyword").map((n) => <li key={n.id}>{n.label}</li>)}</ul>
            )}
          </>
        )}
        {node?.kind === "keyword" && (
          <>
            <h3 style={{ marginTop: 0 }}>{node.label}</h3>
            <p className="muted small">Ключевое слово, общее для {plural(linkedRecords.length, "записи", "записей", "записей")}.</p>
          </>
        )}
        {node && node.kind !== "record" && linkedRecords.length > 0 && (
          <ul className="atoms">
            {linkedRecords.slice(0, 15).map((n) => <li key={n.id}><Link href={`/records/${n.id.slice(2)}`}>{n.label}</Link></li>)}
          </ul>
        )}
      </aside>
    </div>
  );
}
