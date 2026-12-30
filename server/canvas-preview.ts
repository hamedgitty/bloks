// A picture of a canvas, small enough to put on a card: the scene drawn as
// one SVG, so the Library and the side panel show a board as itself and
// not as an icon with a number under it.
//
// The app that draws a canvas is a large one, and loading it to show a
// corner of twenty boards would cost more than the boards do. A card only
// has to be recognised, so this draws the shapes, lines, words and small
// pictures where they are, and leaves out the hand-drawn wobble.
//
// Everything on a canvas is somebody's words or numbers, so nothing goes
// into the picture but numbers made numbers here, colours of a known
// shape, and text escaped. It is only ever shown as an image, which runs
// nothing and fetches nothing, and is served so that it could not if it
// were opened on its own.
import type { CanvasDoc, SceneElement } from "./canvases.ts";

/** Drawn at most, the ones at the back first, as on the canvas. A card
 * the size of a hand shows no more than this. */
const MAX_DRAWN = 1200;
/** Pictures put inside the picture, each and together. */
export const MAX_PICTURE = 400 * 1024;
const MAX_PICTURES = 1200 * 1024;
/** The shape of a card. */
const RATIO = 16 / 10;

const num = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) ? Math.max(-1e7, Math.min(1e7, n)) : 0);
const r = (n: number) => String(Math.round(n * 10) / 10);
const escape = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A colour as the canvas shows it, in the light or, as Excalidraw does
 * it, turned over for the dark: inverted, then its hue brought back. */
export function tone(raw: unknown, dark: boolean, fallback: string): string {
  const said = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const colour = said === "transparent" ? "none" : /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(said) ? said : fallback;
  if (colour === "none" || !dark) return colour;
  const full = colour.length === 4 ? [...colour.slice(1)].map((c) => c + c).join("") : colour.slice(1);
  const [red, green, blue] = [0, 2, 4].map((i) => 0.93 - 0.86 * (parseInt(full.slice(i, i + 2), 16) / 255));
  const out = [-0.574 * red + 1.43 * green + 0.144 * blue, 0.426 * red + 0.43 * green + 0.144 * blue, 0.426 * red + 1.43 * green - 0.856 * blue];
  return `#${out.map((c) => Math.round(Math.max(0, Math.min(1, c)) * 255).toString(16).padStart(2, "0")).join("")}${full.slice(6)}`;
}

interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const pointsOf = (e: SceneElement): Array<[number, number]> =>
  (Array.isArray(e.points) ? e.points : []).slice(0, 2000).flatMap((p) => (Array.isArray(p) ? [[num(e.x) + num(p[0]), num(e.y) + num(p[1])] as [number, number]] : []));

function boundsOf(e: SceneElement): Bounds {
  const points = pointsOf(e);
  if (points.length) {
    const xs = points.map((p) => p[0]);
    const ys = points.map((p) => p[1]);
    return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
  }
  const [x, y, w, h] = [num(e.x), num(e.y), num(e.width), num(e.height)];
  return { left: Math.min(x, x + w), top: Math.min(y, y + h), right: Math.max(x, x + w), bottom: Math.max(y, y + h) };
}

/** A line through its points: straight, or rounded where it turns. */
function pathOf(points: ReadonlyArray<readonly [number, number]>, round: boolean): string {
  if (!round || points.length < 3) return points.map((p, i) => `${i ? "L" : "M"}${r(p[0])} ${r(p[1])}`).join("");
  let d = `M${r(points[0][0])} ${r(points[0][1])}`;
  for (let i = 0; i < points.length - 1; i++) {
    const [a, b, c, e] = [points[i - 1] ?? points[i], points[i], points[i + 1], points[i + 2] ?? points[i + 1]];
    d += `C${r(b[0] + (c[0] - a[0]) / 6)} ${r(b[1] + (c[1] - a[1]) / 6)} ${r(c[0] - (e[0] - b[0]) / 6)} ${r(c[1] - (e[1] - b[1]) / 6)} ${r(c[0])} ${r(c[1])}`;
  }
  return d;
}

function headAt(tip: readonly [number, number], from: readonly [number, number], size: number): string {
  const angle = Math.atan2(tip[1] - from[1], tip[0] - from[0]);
  const wing = (turn: number) => `${r(tip[0] - size * Math.cos(angle + turn))} ${r(tip[1] - size * Math.sin(angle + turn))}`;
  return `M${wing(0.42)}L${r(tip[0])} ${r(tip[1])}L${wing(-0.42)}`;
}

/**
 * The canvas as an SVG, or null when there is nothing on it. `picture`
 * gives a picture on it as a data address, or null for one too big to
 * carry, which is drawn as the grey space it takes.
 */
export function previewSvg(doc: CanvasDoc, options: { dark?: boolean; picture?: (fileId: string) => string | null } = {}): string | null {
  const dark = options.dark === true;
  const shown = doc.elements.filter((e) => !e.isDeleted).slice(0, MAX_DRAWN);
  if (!shown.length) return null;
  const all: Bounds = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  for (const e of shown) {
    const b = boundsOf(e);
    all.left = Math.min(all.left, b.left);
    all.top = Math.min(all.top, b.top);
    all.right = Math.max(all.right, b.right);
    all.bottom = Math.max(all.bottom, b.bottom);
  }
  // one small note is not blown up to fill a card, and a board has some
  // paper around it
  let width = Math.max(all.right - all.left, 360);
  let height = Math.max(all.bottom - all.top, 225);
  const air = Math.max(width, height * RATIO) * 0.06;
  width += air * 2;
  height += air * 2;
  if (width / height < RATIO) width = height * RATIO;
  else height = width / RATIO;
  const left = (all.left + all.right) / 2 - width / 2;
  const top = (all.top + all.bottom) / 2 - height / 2;
  // a line has to be seen at the size of a card, whatever the board's is
  const thin = width / 520;

  let carried = 0;
  const paper = tone(doc.appState.viewBackgroundColor, dark, "#ffffff");
  const parts: string[] = [`<rect x="${r(left)}" y="${r(top)}" width="${r(width)}" height="${r(height)}" fill="${paper === "none" ? tone("#ffffff", dark, "#ffffff") : paper}"/>`];
  for (const e of shown) {
    const [x, y, w, h] = [num(e.x), num(e.y), num(e.width), num(e.height)];
    const stroke = tone(e.strokeColor, dark, tone("#1e1e1e", dark, "#1e1e1e"));
    const fill = tone(e.backgroundColor, dark, "none");
    const line = Math.max(num(e.strokeWidth) || 1, thin);
    const dash = e.strokeStyle === "dashed" ? ` stroke-dasharray="${r(line * 4)} ${r(line * 3)}"` : e.strokeStyle === "dotted" ? ` stroke-dasharray="${r(line)} ${r(line * 2.5)}"` : "";
    const drawn = `stroke="${stroke}" stroke-width="${r(line)}"${dash}`;
    const angle = num(e.angle);
    const turned = angle ? ` transform="rotate(${r((angle * 180) / Math.PI)} ${r(x + w / 2)} ${r(y + h / 2)})"` : "";
    const faint = typeof e.opacity === "number" && e.opacity < 100 ? ` opacity="${r(Math.max(0, num(e.opacity)) / 100)}"` : "";
    const open = `<g${turned}${faint}>`;
    if (e.type === "rectangle" || e.type === "embeddable" || e.type === "iframe") {
      const corner = e.roundness ? Math.min(32, Math.min(Math.abs(w), Math.abs(h)) * 0.25) : 0;
      parts.push(`${open}<rect x="${r(x)}" y="${r(y)}" width="${r(Math.abs(w))}" height="${r(Math.abs(h))}" rx="${r(corner)}" fill="${fill}" ${drawn}/></g>`);
    } else if (e.type === "ellipse") {
      parts.push(`${open}<ellipse cx="${r(x + w / 2)}" cy="${r(y + h / 2)}" rx="${r(Math.abs(w / 2))}" ry="${r(Math.abs(h / 2))}" fill="${fill}" ${drawn}/></g>`);
    } else if (e.type === "diamond") {
      parts.push(`${open}<path d="M${r(x + w / 2)} ${r(y)}L${r(x + w)} ${r(y + h / 2)}L${r(x + w / 2)} ${r(y + h)}L${r(x)} ${r(y + h / 2)}Z" stroke-linejoin="round" fill="${fill}" ${drawn}/></g>`);
    } else if (e.type === "arrow" || e.type === "line" || e.type === "freedraw") {
      const points = pointsOf(e);
      if (points.length < 2) continue;
      const closed = e.type !== "arrow" && Math.hypot(points[0][0] - points[points.length - 1][0], points[0][1] - points[points.length - 1][1]) < 8;
      let d = pathOf(points, Boolean(e.roundness) || e.type === "freedraw");
      const size = Math.max(14, thin * 7);
      if (e.type === "arrow" && e.endArrowhead) d += headAt(points[points.length - 1], points[points.length - 2], size);
      if (e.type === "arrow" && e.startArrowhead) d += headAt(points[0], points[1], size);
      parts.push(`${open}<path d="${d}" fill="${closed ? fill : "none"}" stroke-linecap="round" stroke-linejoin="round" ${drawn}/></g>`);
    } else if (e.type === "text") {
      const size = Math.max(1, num(e.fontSize) || 20);
      const lines = String(e.text ?? "").slice(0, 2000).split("\n").slice(0, 60);
      const step = size * (num(e.lineHeight) || 1.25);
      const [anchor, at] = e.textAlign === "center" ? ["middle", x + w / 2] : e.textAlign === "right" ? ["end", x + w] : ["start", x];
      const mono = e.fontFamily === 3 || e.fontFamily === 8;
      // words on an arrow sit on the line: the paper behind them is what
      // keeps them readable
      const onLine = typeof e.containerId === "string" && shown.some((o) => o.id === e.containerId && (o.type === "arrow" || o.type === "line"));
      const behind = onLine ? `<rect x="${r(x - 4)}" y="${r(y)}" width="${r(w + 8)}" height="${r(h)}" fill="${paper === "none" ? tone("#ffffff", dark, "#ffffff") : paper}"/>` : "";
      const rows = lines.map((l, i) => (l.trim() ? `<tspan x="${r(at)}" y="${r(y + step * i + step / 2 + size * 0.34)}">${escape(l)}</tspan>` : "")).join("");
      parts.push(`${open}${behind}<text font-family="${mono ? "ui-monospace,Menlo,Consolas,monospace" : "Inter,-apple-system,Segoe UI,Roboto,sans-serif"}" font-size="${r(size * (mono ? 0.94 : 0.92))}" text-anchor="${anchor}" fill="${stroke}">${rows}</text></g>`);
    } else if (e.type === "image") {
      const data = typeof e.fileId === "string" && carried < MAX_PICTURES ? (options.picture?.(e.fileId) ?? null) : null;
      if (data && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(data)) {
        carried += data.length;
        parts.push(`${open}<image x="${r(x)}" y="${r(y)}" width="${r(Math.abs(w))}" height="${r(Math.abs(h))}" preserveAspectRatio="none" href="${data}"/></g>`);
      } else {
        parts.push(`${open}<rect x="${r(x)}" y="${r(y)}" width="${r(Math.abs(w))}" height="${r(Math.abs(h))}" rx="8" fill="${tone("#dee2e6", dark, "#dee2e6")}"/></g>`);
      }
    } else if (e.type === "frame" || e.type === "magicframe") {
      const name = typeof e.name === "string" && e.name ? `<text x="${r(x)}" y="${r(y - 8)}" font-family="Inter,-apple-system,Segoe UI,Roboto,sans-serif" font-size="${r(Math.max(14, thin * 9))}" fill="${tone("#868e96", dark, "#868e96")}">${escape(e.name.slice(0, 120))}</text>` : "";
      parts.push(`${open}<rect x="${r(x)}" y="${r(y)}" width="${r(Math.abs(w))}" height="${r(Math.abs(h))}" rx="8" fill="none" stroke="${tone("#adb5bd", dark, "#adb5bd")}" stroke-width="${r(Math.max(1, thin))}"/>${name}</g>`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${r(left)} ${r(top)} ${r(width)} ${r(height)}" width="640" height="400">${parts.join("")}</svg>`;
}
