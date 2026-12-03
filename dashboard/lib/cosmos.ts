// Космическая карта базы: проекты — звёзды, записи — планеты на орбитах вокруг своего проекта.
// Здесь только расчёт сцены и геометрия, без рисования: всё это проверяется обычными тестами.

export type GraphData = {
  records: { id: string; title: string; source: string; project_id: string | null; at: string; keywords: string[] }[];
  projects: { id: string; name: string }[];
};

export type Vec = [number, number, number];

export type Star = {
  id: string;
  // null — «звезда» записей без проекта.
  projectId: string | null;
  label: string;
  pos: Vec;
  size: number;
  // 0..1: оттенок от голубого к оранжевому; у каждого проекта свой и всегда один и тот же.
  tint: number;
  count: number;
  // Наклон плоскости орбит и её поворот: у каждой системы свои, планеты одной системы лежат в одной плоскости.
  incline: number;
  node: number;
  // Радиусы орбит системы и радиус самой дальней.
  orbits: number[];
  system: number;
};

export type Planet = {
  id: string;
  recordId: string;
  label: string;
  source: string;
  at: string;
  keywords: string[];
  star: number;
  orbit: number;
  phase: number;
  // Радиан в секунду. Дальние планеты идут медленнее, как настоящие.
  speed: number;
  size: number;
};

export type Link = { id: string; words: string[] };
// center и extent — середина карты и радиус шара вокруг неё, в который помещаются все системы.
export type Cosmos = { stars: Star[]; planets: Planet[]; links: Map<string, Link[]>; center: Vec; extent: number };

export const NO_PROJECT = "Без проекта";
const RINGS = 9;
const MAX_LINKS = 12;
// Слово, которое встречается в большой доле записей, ничего не связывает: по нему соединилось бы всё со всем.
const COMMON_SHARE = 0.4;
const GOLDEN_ANGLE = 2.399963229728653;

// Число от 0 до 1 по строке. Одна и та же строка всегда даёт одно и то же число:
// карта не перетасовывается при каждом заходе.
export function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0) / 4294967296;
}

export function buildCosmos(data: GraphData): Cosmos {
  const names = new Map(data.projects.map((project) => [project.id, project.name]));
  const groups = new Map<string | null, GraphData["records"]>();
  for (const record of data.records) {
    // Запись с проектом, которого нет в списке, не теряется: она уходит к записям без проекта.
    const key = record.project_id !== null && names.has(record.project_id) ? record.project_id : null;
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }

  // Самые большие проекты ближе к центру; записи без проекта — на краю.
  const order = [...groups.keys()].sort((a, b) => {
    if (a === null || b === null) return a === null ? 1 : -1;
    return groups.get(b)!.length - groups.get(a)!.length || names.get(a)!.localeCompare(names.get(b)!, "ru");
  });

  const stars: Star[] = [];
  const planets: Planet[] = [];
  for (const key of order) {
    const records = [...groups.get(key)!].sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
    const seed = key ?? "none";
    const size = 7 + Math.min(9, Math.sqrt(records.length) * 2.2);
    const rings = Math.min(records.length, RINGS);
    const orbits = Array.from({ length: rings }, (_, ring) => size * 1.8 + 16 + ring * 10);
    const perRing = Math.ceil(records.length / rings);
    const starIndex = stars.length;
    stars.push({
      id: `p:${seed}`, projectId: key, label: key === null ? NO_PROJECT : names.get(key)!, pos: [0, 0, 0], size,
      tint: hash(`tint:${seed}`), count: records.length,
      incline: (hash(`incline:${seed}`) - 0.5) * 1.1, node: hash(`node:${seed}`) * Math.PI * 2,
      orbits, system: orbits[orbits.length - 1] + 8,
    });
    records.forEach((record, j) => {
      const ring = j % rings;
      const orbit = orbits[ring];
      planets.push({
        id: `r:${record.id}`, recordId: record.id, label: record.title, source: record.source, at: record.at,
        keywords: [...new Set(record.keywords.map((word) => word.trim().toLowerCase()).filter(Boolean))],
        star: starIndex, orbit,
        // Соседи по орбите разведены равномерно, а сами орбиты сдвинуты друг относительно друга.
        phase: (Math.floor(j / rings) / perRing) * Math.PI * 2 + hash(`phase:${seed}`) * Math.PI * 2 + ring * 0.7,
        speed: 0.2 / Math.sqrt(orbit / 20),
        size: 3.2,
      });
    });
  }

  // Звёзды раскладываются по спирали, как в галактике: шаг такой, чтобы соседние системы не налезали друг на друга.
  // Шаг считается от самой большой системы, без запаса сверх нужного: при двух-трёх маленьких системах
  // лишний простор превращал карту в пару точек посреди пустоты.
  const gap = Math.max(...stars.map((star) => star.system), 30) * 1.2 + 12;
  stars.forEach((star, i) => {
    // Сдвиг под корнем отодвигает первое кольцо спирали от центральной звезды: без него две самые большие системы соприкасались.
    const radius = gap * Math.sqrt(i + 1.2) * 1.15;
    const angle = i * GOLDEN_ANGLE;
    // Первая звезда стоит ровно в центре: на неё смотрит камера при общем виде.
    star.pos = i === 0 ? [0, 0, 0] : [Math.cos(angle) * radius, (hash(`height:${star.id}`) - 0.5) * gap * 0.7, Math.sin(angle) * radius];
  });
  // Середина считается по самим звёздам, а не от первой из них: при двух-трёх системах карта иначе
  // занимала бы один угол кадра.
  const count = Math.max(1, stars.length);
  const center = [0, 1, 2].map((axis) => stars.reduce((sum, star) => sum + star.pos[axis], 0) / count) as Vec;
  const extent = Math.max(40, ...stars.map((star) =>
    Math.hypot(star.pos[0] - center[0], star.pos[1] - center[1], star.pos[2] - center[2]) + star.system));

  // Связи между планетами: общие ключевые слова из карточек записей.
  const users = new Map<string, string[]>();
  for (const planet of planets) for (const word of planet.keywords) users.set(word, [...(users.get(word) ?? []), planet.id]);
  const shared = new Map<string, Map<string, string[]>>();
  const tooCommon = Math.max(4, planets.length * COMMON_SHARE);
  for (const [word, ids] of users) {
    if (ids.length < 2 || ids.length > tooCommon) continue;
    for (const a of ids) {
      for (const b of ids) {
        if (a === b) continue;
        if (!shared.has(a)) shared.set(a, new Map());
        shared.get(a)!.set(b, [...(shared.get(a)!.get(b) ?? []), word]);
      }
    }
  }
  const links = new Map<string, Link[]>();
  for (const [id, others] of shared) {
    links.set(id, [...others].map(([other, words]) => ({ id: other, words }))
      .sort((a, b) => b.words.length - a.words.length || a.id.localeCompare(b.id)).slice(0, MAX_LINKS));
  }
  return { stars, planets, links, center, extent };
}

// Точка на орбите системы: круг радиуса orbit в наклонённой плоскости звезды.
export function orbitPoint(star: Star, orbit: number, angle: number): Vec {
  const x = orbit * Math.cos(angle);
  const z = orbit * Math.sin(angle);
  const y1 = -z * Math.sin(star.incline);
  const z1 = z * Math.cos(star.incline);
  return [
    star.pos[0] + x * Math.cos(star.node) + z1 * Math.sin(star.node),
    star.pos[1] + y1,
    star.pos[2] - x * Math.sin(star.node) + z1 * Math.cos(star.node),
  ];
}

export const planetPosition = (planet: Planet, star: Star, seconds: number): Vec =>
  orbitPoint(star, planet.orbit, planet.phase + planet.speed * seconds);

export type Camera = { target: Vec; yaw: number; pitch: number; distance: number };
export type Projected = { x: number; y: number; scale: number; depth: number };

// Переводит точку пространства в точку экрана. null — точка позади камеры или слишком близко к ней.
export function project(point: Vec, camera: Camera, width: number, height: number): Projected | null {
  const dx = point[0] - camera.target[0];
  const dy = point[1] - camera.target[1];
  const dz = point[2] - camera.target[2];
  const x1 = dx * Math.cos(camera.yaw) + dz * Math.sin(camera.yaw);
  const z1 = -dx * Math.sin(camera.yaw) + dz * Math.cos(camera.yaw);
  const y2 = dy * Math.cos(camera.pitch) - z1 * Math.sin(camera.pitch);
  const z2 = dy * Math.sin(camera.pitch) + z1 * Math.cos(camera.pitch);
  const depth = z2 + camera.distance;
  if (depth < 8) return null;
  const scale = (Math.min(width, height) * 0.9) / depth;
  return { x: width / 2 + x1 * scale, y: height / 2 - y2 * scale, scale, depth };
}

// Вид, в который помещается вся карта.
export const overview = (cosmos: Pick<Cosmos, "center" | "extent">): Camera =>
  ({ target: cosmos.center, yaw: 0.6, pitch: 0.5, distance: cosmos.extent * 1.45 + 30 });

// Вид на одну систему: звезда в центре, орбиты целиком в кадре.
export const closeUp = (star: Star, camera: Camera): Camera => ({ ...camera, target: star.pos, distance: star.system * 2.2 + 50 });

// Ряд случайных чисел от 0 до 1 с заданным началом (mulberry32). Для россыпи фоновых звёзд: hash по соседним
// строкам даёт заметные полосы, а этот ряд ложится ровно и при этом одинаков при каждом заходе.
export function randomSeries(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Цвет звезды по её оттенку: от голубых гигантов до оранжевых карликов.
const STAR_COLORS = ["#a9c2ff", "#d5e0ff", "#fff6dc", "#ffe0a8", "#ffbf91"];
export const starColor = (star: Star) => (star.projectId === null ? "#9aa0b4" : STAR_COLORS[Math.floor(star.tint * STAR_COLORS.length) % STAR_COLORS.length]);
