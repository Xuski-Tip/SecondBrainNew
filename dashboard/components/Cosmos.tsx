"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  type Camera, type GraphData, type Projected, type Vec, buildCosmos, closeUp, orbitPoint, overview, planetPosition,
  project, randomSeries, starColor,
} from "@/lib/cosmos";
import { SOURCES, formatDate, plural, sourceLabel } from "@/lib/format";

const SPACE = "#05060b";
// В кадр попадает примерно восьмая часть неба, поэтому точек нужно много.
const BACKGROUND_STARS = 1100;
// Сколько секунд после последнего движения мыши карта стоит, прежде чем снова начать медленно поворачиваться.
const IDLE_SECONDS = 4;

type Hit = { id: string; x: number; y: number; r: number; depth: number };

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const mix = (from: number, to: number, share: number) => from + (to - from) * share;

export default function Cosmos({ data }: { data: GraphData }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cosmos = useMemo(() => buildCosmos(data), [data]);
  const [selected, setSelected] = useState<string | null>(null);
  // Камера живёт вне состояния React: она меняется на каждом кадре.
  const camera = useRef<Camera>(overview(cosmos.extent));
  const goal = useRef<{ target: Vec; distance: number } | null>(null);
  const hover = useRef<string | null>(null);
  const redraw = useRef<() => void>(() => undefined);
  // Время сцены тоже снаружи: выбор объекта перезапускает рисование, а планеты при этом не должны прыгать.
  const clock = useRef(0);

  const starOf = useMemo(() => new Map(cosmos.stars.map((star, i) => [star.id, i])), [cosmos]);
  const planetOf = useMemo(() => new Map(cosmos.planets.map((planet) => [planet.id, planet])), [cosmos]);

  // Что подсвечено: выбранная звезда со своими планетами или выбранная планета, её звезда и связанные планеты.
  const lit = useMemo(() => {
    if (!selected) return null;
    const ids = new Set<string>([selected]);
    const planet = planetOf.get(selected);
    if (planet) {
      ids.add(cosmos.stars[planet.star].id);
      for (const link of cosmos.links.get(selected) ?? []) ids.add(link.id);
    } else {
      const index = starOf.get(selected);
      for (const other of cosmos.planets) if (other.star === index) ids.add(other.id);
    }
    return ids;
  }, [selected, cosmos, planetOf, starOf]);

  useEffect(() => {
    camera.current = overview(cosmos.extent);
    goal.current = null;
  }, [cosmos]);

  // Выбор объекта подводит камеру к его системе.
  useEffect(() => {
    if (!selected) return;
    const index = planetOf.get(selected)?.star ?? starOf.get(selected);
    if (index === undefined) return;
    const view = closeUp(cosmos.stars[index], camera.current);
    goal.current = { target: view.target, distance: view.distance };
    redraw.current();
  }, [selected, cosmos, planetOf, starOf]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;

    const styles = getComputedStyle(document.documentElement);
    const css = (name: string) => styles.getPropertyValue(name).trim();
    const ink = css("--ink");
    const muted = css("--muted");
    const accent = css("--accent");
    const font = getComputedStyle(document.body).fontFamily;
    const planetColor = (source: string) => css(SOURCES[source] ? `--series-${SOURCES[source].slot}` : "--series-other");
    const colors = new Map(cosmos.planets.map((planet) => [planet.id, planetColor(planet.source)]));

    // Далёкие звёзды фона: точки на сфере вокруг камеры. Они только поворачиваются вместе с ней, но не приближаются.
    const random = randomSeries(20261203);
    const backdrop = Array.from({ length: BACKGROUND_STARS }, () => {
      const z = random() * 2 - 1;
      const angle = random() * Math.PI * 2;
      const ring = Math.sqrt(1 - z * z);
      return { v: [ring * Math.cos(angle), z, ring * Math.sin(angle)] as Vec, light: 0.3 + random() * 0.6, size: random() < 0.14 ? 2 : 1.2 };
    });

    const still = window.matchMedia("(prefers-reduced-motion: reduce)");
    let hits: Hit[] = [];
    const hitOf = new Map<string, Hit>();
    let frame = 0;
    let last = performance.now();
    let touched = -Infinity;
    let dragging = false;

    function draw() {
      const ratio = window.devicePixelRatio || 1;
      const width = canvas!.clientWidth;
      const height = canvas!.clientHeight;
      if (canvas!.width !== Math.round(width * ratio) || canvas!.height !== Math.round(height * ratio)) {
        canvas!.width = Math.round(width * ratio);
        canvas!.height = Math.round(height * ratio);
      }
      const view = camera.current;
      const c = context!;
      c.setTransform(ratio, 0, 0, ratio, 0, 0);
      c.globalAlpha = 1;
      c.fillStyle = SPACE;
      c.fillRect(0, 0, width, height);

      // Две едва заметные туманности, чтобы чёрный не был плоским.
      for (const [x, y, radius, color] of [
        [width * 0.22, height * 0.3, Math.max(width, height) * 0.55, "rgba(70, 96, 190, 0.11)"],
        [width * 0.8, height * 0.78, Math.max(width, height) * 0.5, "rgba(150, 82, 160, 0.08)"],
      ] as const) {
        const cloud = c.createRadialGradient(x, y, 0, x, y, radius);
        cloud.addColorStop(0, color);
        cloud.addColorStop(1, "rgba(0, 0, 0, 0)");
        c.fillStyle = cloud;
        c.fillRect(0, 0, width, height);
      }

      const far: Camera = { target: [0, 0, 0], yaw: view.yaw, pitch: view.pitch, distance: 0 };
      c.fillStyle = "#dfe6ff";
      for (const dot of backdrop) {
        const p = project([dot.v[0] * 100, dot.v[1] * 100, dot.v[2] * 100], far, width, height);
        if (!p) continue;
        c.globalAlpha = dot.light;
        c.fillRect(p.x, p.y, dot.size, dot.size);
      }

      const focus = hover.current ?? selected;
      const isLit = (id: string) => !lit || lit.has(id) || id === hover.current;
      const starAt = cosmos.stars.map((star) => project(star.pos, view, width, height));
      const planetAt: (Projected | null)[] = cosmos.planets.map((planet) =>
        project(planetPosition(planet, cosmos.stars[planet.star], clock.current), view, width, height));
      const focusStar = focus ? planetOf.get(focus)?.star ?? starOf.get(focus) ?? -1 : -1;

      // Орбиты: у выбранной системы ярче, у далёких и мелких на экране не рисуются вовсе.
      c.lineWidth = 1;
      cosmos.stars.forEach((star, i) => {
        const at = starAt[i];
        if (!at || (i !== focusStar && star.system * at.scale < 26)) return;
        c.globalAlpha = i === focusStar ? 0.34 : lit ? 0.05 : 0.13;
        c.strokeStyle = i === focusStar ? ink : muted;
        for (const orbit of star.orbits) {
          c.beginPath();
          let pen = false;
          for (let step = 0; step <= 48; step += 1) {
            const p = project(orbitPoint(star, orbit, (step / 48) * Math.PI * 2), view, width, height);
            if (!p) {
              pen = false;
              continue;
            }
            if (pen) c.lineTo(p.x, p.y);
            else c.moveTo(p.x, p.y);
            pen = true;
          }
          c.stroke();
        }
      });

      // Линии от выбранной планеты к тем, с кем у неё общие ключевые слова.
      const chosen = selected ? planetOf.get(selected) : undefined;
      if (chosen) {
        const from = planetAt[cosmos.planets.indexOf(chosen)];
        c.strokeStyle = accent;
        c.setLineDash([4, 5]);
        c.globalAlpha = 0.6;
        for (const link of cosmos.links.get(chosen.id) ?? []) {
          const to = planetAt[cosmos.planets.indexOf(planetOf.get(link.id)!)];
          if (!from || !to) continue;
          c.beginPath();
          c.moveTo(from.x, from.y);
          c.lineTo(to.x, to.y);
          c.stroke();
        }
        c.setLineDash([]);
      }

      // Все тела рисуются от дальних к ближним, чтобы ближние перекрывали дальние.
      type Body = { id: string; at: Projected; star?: number; planet?: number };
      const bodies: Body[] = [];
      starAt.forEach((at, i) => at && bodies.push({ id: cosmos.stars[i].id, at, star: i }));
      planetAt.forEach((at, i) => at && bodies.push({ id: cosmos.planets[i].id, at, planet: i }));
      bodies.sort((a, b) => b.at.depth - a.at.depth);

      hits = [];
      hitOf.clear();
      for (const body of bodies) {
        const { x, y, scale } = body.at;
        if (x < -80 || y < -80 || x > width + 80 || y > height + 80) continue;
        const bright = isLit(body.id);
        if (body.star !== undefined) {
          const star = cosmos.stars[body.star];
          const color = starColor(star);
          const core = Math.max(3, star.size * scale * 0.55);
          const halo = c.createRadialGradient(x, y, 0, x, y, core * 6);
          halo.addColorStop(0, color);
          halo.addColorStop(0.16, color);
          halo.addColorStop(0.38, "rgba(255, 255, 255, 0.12)");
          halo.addColorStop(1, "rgba(255, 255, 255, 0)");
          c.globalAlpha = bright ? 1 : 0.25;
          c.fillStyle = halo;
          c.beginPath();
          c.arc(x, y, core * 6, 0, Math.PI * 2);
          c.fill();
          c.fillStyle = "#ffffff";
          c.globalAlpha = bright ? 0.95 : 0.3;
          c.beginPath();
          c.arc(x, y, core * 0.55, 0, Math.PI * 2);
          c.fill();
          hits.push({ id: body.id, x, y, r: core * 1.6, depth: body.at.depth });
          hitOf.set(body.id, hits[hits.length - 1]);
        } else {
          const planet = cosmos.planets[body.planet!];
          const radius = Math.max(1.8, planet.size * scale);
          c.globalAlpha = bright ? 1 : 0.22;
          c.fillStyle = colors.get(planet.id)!;
          c.beginPath();
          c.arc(x, y, radius, 0, Math.PI * 2);
          c.fill();
          // Блик со стороны звезды: планета читается как шар, а не как кружок.
          const sun = starAt[planet.star];
          if (sun && radius > 3) {
            const away = Math.hypot(sun.x - x, sun.y - y) || 1;
            c.globalAlpha = bright ? 0.5 : 0.1;
            c.fillStyle = "#ffffff";
            c.beginPath();
            c.arc(x + ((sun.x - x) / away) * radius * 0.35, y + ((sun.y - y) / away) * radius * 0.35, radius * 0.38, 0, Math.PI * 2);
            c.fill();
          }
          hits.push({ id: body.id, x, y, r: radius, depth: body.at.depth });
          hitOf.set(body.id, hits[hits.length - 1]);
        }
        if (body.id === selected) {
          c.globalAlpha = 1;
          c.strokeStyle = accent;
          c.lineWidth = 1.5;
          c.beginPath();
          c.arc(x, y, hits[hits.length - 1].r + 5, 0, Math.PI * 2);
          c.stroke();
          c.lineWidth = 1;
        }
      }

      // Подписи: звёзды — когда их система достаточно крупна на экране, планеты — у выбранной системы и под мышью.
      c.textBaseline = "middle";
      for (const body of bodies) {
        const { x, y, scale } = body.at;
        const hit = hitOf.get(body.id);
        if (!hit) continue;
        if (body.star !== undefined) {
          const star = cosmos.stars[body.star];
          // Когда звёзд немного, подписаны все; когда много — только те, чья система крупна на экране.
          if (body.star !== focusStar && body.id !== focus && cosmos.stars.length > 14 && star.system * scale < 30) continue;
          c.globalAlpha = isLit(body.id) ? 1 : 0.35;
          c.fillStyle = ink;
          c.font = `600 13px ${font}`;
          c.fillText(star.label.length > 34 ? `${star.label.slice(0, 32)}…` : star.label, x + hit.r + 8, y);
        } else {
          const planet = cosmos.planets[body.planet!];
          // У небольшой выбранной системы подписаны все планеты; у большой подписи слились бы в кашу.
          const near = body.id === focus || (planet.star === focusStar && cosmos.stars[planet.star].count <= 10 && Boolean(selected) && !chosen)
            || (chosen !== undefined && lit?.has(body.id));
          if (!near) continue;
          c.globalAlpha = body.id === focus ? 1 : 0.8;
          c.fillStyle = body.id === focus ? ink : muted;
          c.font = `12px ${font}`;
          c.fillText(planet.label.length > 40 ? `${planet.label.slice(0, 38)}…` : planet.label, x + hit.r + 6, y);
        }
      }
      c.globalAlpha = 1;
    }

    function tick(now: number) {
      const delta = Math.min(0.1, (now - last) / 1000);
      last = now;
      const view = camera.current;
      if (!still.matches) {
        clock.current += delta;
        // Пока человек ничего не трогает, карта медленно поворачивается сама.
        if (!dragging && (now - touched) / 1000 > IDLE_SECONDS) view.yaw += delta * 0.035;
      }
      if (goal.current) {
        const share = still.matches ? 1 : 1 - Math.pow(0.002, delta);
        view.target = [0, 1, 2].map((axis) => mix(view.target[axis], goal.current!.target[axis], share)) as Vec;
        view.distance = mix(view.distance, goal.current.distance, share);
        if (Math.abs(view.distance - goal.current.distance) < 0.5) goal.current = null;
      }
      draw();
      // При выключенной анимации кадр рисуется только по событию: планеты стоят, камера не плывёт.
      frame = still.matches && !goal.current ? 0 : requestAnimationFrame(tick);
    }
    const wake = () => {
      if (!frame) {
        last = performance.now();
        frame = requestAnimationFrame(tick);
      }
    };
    redraw.current = wake;

    const point = (event: PointerEvent | WheelEvent) => {
      const rect = canvas.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    // Ближайшее к камере тело под указателем; область попадания шире самого тела, иначе мелкую планету не поймать.
    const pick = (x: number, y: number) => {
      let best: Hit | null = null;
      for (const hit of hits) {
        if (Math.hypot(hit.x - x, hit.y - y) > hit.r + 7) continue;
        if (!best || hit.depth < best.depth) best = hit;
      }
      return best?.id ?? null;
    };

    const fingers = new Map<number, { x: number; y: number }>();
    let moved = false;
    let pinch = 0;
    const onDown = (event: PointerEvent) => {
      fingers.set(event.pointerId, point(event));
      canvas.setPointerCapture(event.pointerId);
      dragging = true;
      moved = false;
      pinch = 0;
      touched = performance.now();
    };
    const onMove = (event: PointerEvent) => {
      const p = point(event);
      const before = fingers.get(event.pointerId);
      touched = performance.now();
      if (before && fingers.size === 2) {
        // Два пальца: расстояние между ними меняет приближение.
        fingers.set(event.pointerId, p);
        const [a, b] = [...fingers.values()];
        const spread = Math.hypot(a.x - b.x, a.y - b.y);
        if (pinch > 0 && spread > 0) zoom(pinch / spread);
        pinch = spread;
        moved = true;
        wake();
        return;
      }
      if (before) {
        const dx = p.x - before.x;
        const dy = p.y - before.y;
        if (Math.abs(dx) + Math.abs(dy) > 2) moved = true;
        camera.current.yaw -= dx * 0.006;
        camera.current.pitch = clamp(camera.current.pitch + dy * 0.006, -1.35, 1.35);
        fingers.set(event.pointerId, p);
        wake();
        return;
      }
      const id = pick(p.x, p.y);
      if (id !== hover.current) {
        hover.current = id;
        canvas.style.cursor = id ? "pointer" : "grab";
        wake();
      }
    };
    const onUp = (event: PointerEvent) => {
      const wasDrag = fingers.has(event.pointerId);
      fingers.delete(event.pointerId);
      if (fingers.size === 0) dragging = false;
      pinch = 0;
      if (wasDrag && !moved) {
        const p = point(event);
        setSelected(pick(p.x, p.y));
      }
    };
    function zoom(factor: number) {
      goal.current = null;
      camera.current.distance = clamp(camera.current.distance * factor, 45, cosmos.extent * 6 + 400);
    }
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      touched = performance.now();
      zoom(event.deltaY < 0 ? 1 / 1.14 : 1.14);
      wake();
    };
    const onLeave = () => {
      if (hover.current) {
        hover.current = null;
        wake();
      }
    };
    const onVisible = () => {
      if (document.hidden) {
        cancelAnimationFrame(frame);
        frame = 0;
      } else wake();
    };

    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointercancel", onUp);
    canvas.addEventListener("pointerleave", onLeave);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    document.addEventListener("visibilitychange", onVisible);
    still.addEventListener("change", wake);
    const observer = new ResizeObserver(wake);
    observer.observe(canvas);
    wake();
    return () => {
      cancelAnimationFrame(frame);
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointercancel", onUp);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.removeEventListener("wheel", onWheel);
      document.removeEventListener("visibilitychange", onVisible);
      still.removeEventListener("change", wake);
      observer.disconnect();
    };
  }, [cosmos, selected, lit, planetOf, starOf]);

  function showAll() {
    setSelected(null);
    const view = overview(cosmos.extent);
    goal.current = { target: view.target, distance: view.distance };
    redraw.current();
  }

  const planet = selected ? planetOf.get(selected) ?? null : null;
  const starIndex = planet ? planet.star : selected ? starOf.get(selected) ?? -1 : -1;
  const star = starIndex >= 0 ? cosmos.stars[starIndex] : null;
  const system = star ? cosmos.planets.filter((item) => item.star === starIndex) : [];
  const linked = planet ? (cosmos.links.get(planet.id) ?? []).map((link) => ({ ...link, planet: planetOf.get(link.id)! })) : [];
  const sources = [...new Set(data.records.map((record) => record.source))].sort((a, b) => (SOURCES[a]?.slot ?? 99) - (SOURCES[b]?.slot ?? 99));

  return (
    <div className="graph-wrap">
      <div>
        <div className="cosmos">
          <canvas ref={canvasRef} className="graph-canvas"
            aria-label="Карта базы в виде космоса: проекты показаны звёздами, записи — планетами вокруг них" />
          <button type="button" className="cosmos-reset" onClick={showAll}>Весь космос</button>
        </div>
        <ul className="legend">
          <li><span className="dot star-dot" />звезда — проект</li>
          {sources.map((source) => (
            <li key={source}>
              <span className="dot" style={{ background: SOURCES[source] ? `var(--series-${SOURCES[source].slot})` : "var(--series-other)", borderRadius: "50%" }} />
              планета — {sourceLabel(source)}
            </li>
          ))}
          <li><span className="dash" />общие ключевые слова</li>
        </ul>
        <p className="muted small">
          Перетаскивание поворачивает карту, колесо мыши приближает, щелчок по звезде или планете подводит к ней и показывает подробности.
        </p>
        <details>
          <summary>Проекты списком</summary>
          <ul className="atoms" style={{ marginTop: 8 }}>
            {cosmos.stars.map((item) => (
              <li key={item.id}>
                <button type="button" className="quiet" onClick={() => setSelected(item.id)}>{item.label}</button>
                <span className="muted small"> — {plural(item.count, "запись", "записи", "записей")}</span>
              </li>
            ))}
          </ul>
        </details>
      </div>

      <aside className="plain" aria-live="polite">
        {!star && <p className="muted" style={{ margin: 0 }}>Выберите звезду или планету, чтобы увидеть, что это и с чем связано.</p>}
        {star && !planet && (
          <>
            <h3 style={{ marginTop: 0 }}>{star.label}</h3>
            <p className="muted small">
              {star.projectId ? "Проект" : "Записи без проекта"}, {plural(system.length, "планета", "планеты", "планет")} на карте.
            </p>
            {star.projectId && <p><Link href={`/projects/${encodeURIComponent(star.label)}`}>Открыть проект</Link></p>}
            <ul className="atoms">
              {system.slice(0, 15).map((item) => (
                <li key={item.id}><button type="button" className="quiet" style={{ textAlign: "left" }} onClick={() => setSelected(item.id)}>{item.label}</button></li>
              ))}
            </ul>
            {system.length > 15 && <p className="muted small">И ещё {system.length - 15}.</p>}
          </>
        )}
        {planet && star && (
          <>
            <h3 style={{ marginTop: 0 }}>{planet.label}</h3>
            <p className="muted small">{sourceLabel(planet.source)}, {formatDate(planet.at)}</p>
            <p className="small">
              Вращается вокруг{" "}
              <button type="button" className="quiet" onClick={() => setSelected(star.id)}>{star.label}</button>
            </p>
            <p><Link href={`/records/${planet.recordId}`}>Открыть запись</Link></p>
            {planet.keywords.length > 0 && <ul className="tags">{planet.keywords.slice(0, 12).map((word) => <li key={word}>{word}</li>)}</ul>}
            {linked.length > 0 && (
              <>
                <h3>Общие темы</h3>
                <ul className="atoms">
                  {linked.map((link) => (
                    <li key={link.id}>
                      <button type="button" className="quiet" style={{ textAlign: "left" }} onClick={() => setSelected(link.id)}>{link.planet.label}</button>
                      <span className="muted small"> — {link.words.slice(0, 3).join(", ")}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </aside>
    </div>
  );
}
