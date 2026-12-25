/**
 * بديل صغير لمكتبة canvas يشتغل على Cloudflare: يحول أوامر الرسم إلى SVG،
 * و resvg (WebAssembly) يحوله لصورة PNG. بيه بس الأوامر الي تستخدمها ملفات render/.
 */
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import bidiFactory from "bidi-js";
import coverage from "./coverage.json";

// ───────────── الخطوط ─────────────
type FontName = keyof typeof coverage | "Cairo_500Medium" | "Cairo_700Bold";
const FAMILY: Partial<Record<FontName, string>> = {
  NotoSans_700Bold: "Noto Sans",
  NotoEmoji_700Bold: "Noto Emoji",
  NotoSansMath_400Regular: "Noto Sans Math",
  NotoSansSymbols_700Bold: "Noto Sans Symbols",
  NotoSansSymbols2_400Regular: "Noto Sans Symbols 2",
};
const FALLBACK = Object.keys(FAMILY) as (keyof typeof coverage)[];
const loaded = new Map<string, Uint8Array>();
const ranges = new Map<string, [number, number][]>();

function covers(font: keyof typeof coverage, cp: number): boolean {
  let r = ranges.get(font);
  if (!r) {
    r = coverage[font].split(",").map((p) => {
      const [a, b] = p.split("-").map((x) => Number.parseInt(x, 16));
      return [a, b ?? a] as [number, number];
    });
    ranges.set(font, r);
  }
  let lo = 0;
  let hi = r.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < r[mid][0]) hi = mid - 1;
    else if (cp > r[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

const bidi = bidiFactory();
interface Run {
  font: FontName | null;
  text: string;
  level: number;
}
const plain = (text: string) => text.replace(/\ufe0f/g, "");

function fontOf(cp: number): FontName | null {
  if (cp <= 0x20 || cp === 0x200d || covers("Cairo_900Black", cp)) return null;
  return FALLBACK.find((n) => covers(n, cp)) ?? null;
}

/** يقسم النص لقطع (خط واتجاه واحد لكل قطعة) مرتبة من اليسار لليمين مثل ما تنرسم. null = كايرو */
function runs(raw: string, rtl = false): Run[] {
  const text = plain(raw);
  const { levels } = bidi.getEmbeddingLevels(text, rtl ? "rtl" : "ltr");
  const list: Run[] = [];
  let at = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    const level = levels[at];
    at += ch.length;
    const last = list[list.length - 1];
    const sticky = cp === 0x200d || (cp >= 0x300 && cp <= 0x36f) || (cp >= 0x1f3fb && cp <= 0x1f3ff);
    const font = sticky && last ? last.font : fontOf(cp);
    if (last && last.font === font && (last.level === level || sticky)) last.text += ch;
    else list.push({ font, text: ch, level });
  }
  // المسافات بأطراف القطع تصير قطع وحدها، حتى يبقى مكانها صحيح بالعربي
  if (list.length > 1)
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i].text.match(/^(\s*)([\s\S]*?)(\s*)$/)!;
      if (!m[2] || (!m[1] && !m[3])) continue;
      list.splice(i, 1, ...[m[1], m[2], m[3]].filter(Boolean).map((x) => ({ ...list[i], text: x })));
    }
  // ترتيب القطع بالعرض: نعكس كل مجموعة مستواها n أو أعلى، من الأعلى للأدنى
  const max = Math.max(0, ...list.map((x) => x.level));
  for (let n = max; n > 0; n--)
    for (let a = 0; a < list.length; a++) {
      if (list[a].level < n) continue;
      let b = a;
      while (b + 1 < list.length && list[b + 1].level >= n) b++;
      list.splice(a, b - a + 1, ...list.slice(a, b + 1).reverse());
      a = b;
    }
  return list;
}
const extraFonts = (text: string): FontName[] => {
  const out = new Set<FontName>();
  for (const ch of plain(text)) {
    const f = fontOf(ch.codePointAt(0)!);
    if (f) out.add(f);
  }
  return [...out];
};

/** عرض الحروف بالخطوط الاحتياطية من جداول الخط نفسه (cmap + hmtx) */
const tables = new Map<string, (cp: number) => number>();
function advances(font: FontName): (cp: number) => number {
  const hit = tables.get(font);
  if (hit) return hit;
  const [b] = fontBuffers([font]);
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const t: Record<string, number> = {};
  for (let i = 0; i < v.getUint16(4); i++) {
    const o = 12 + i * 16;
    t[String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3])] = v.getUint32(o + 8);
  }
  const upm = v.getUint16(t.head + 18);
  const nH = v.getUint16(t.hhea + 34);
  let f12 = 0;
  let f4 = 0;
  for (let i = 0; i < v.getUint16(t.cmap + 2); i++) {
    const o = t.cmap + v.getUint32(t.cmap + 4 + i * 8 + 4);
    if (v.getUint16(o) === 12) f12 = o;
    if (v.getUint16(o) === 4) f4 = o;
  }
  const gid = (cp: number): number => {
    if (f12)
      for (let i = 0, n = v.getUint32(f12 + 12); i < n; i++) {
        const o = f12 + 16 + i * 12;
        if (cp >= v.getUint32(o) && cp <= v.getUint32(o + 4)) return v.getUint32(o + 8) + cp - v.getUint32(o);
      }
    if (f4 && cp < 0x10000)
      for (let i = 0, n = v.getUint16(f4 + 6); i < n; i += 2) {
        if (cp > v.getUint16(f4 + 14 + i)) continue;
        const start = v.getUint16(f4 + 16 + n + i);
        if (cp < start) return 0;
        const delta = v.getUint16(f4 + 16 + 2 * n + i);
        const ro = f4 + 16 + 3 * n + i;
        const off = v.getUint16(ro);
        const g = off ? v.getUint16(ro + off + (cp - start) * 2) : cp;
        return g ? (g + delta) & 0xffff : 0;
      }
    return 0;
  };
  const fn = (cp: number) =>
    cp === 0x200d || (cp >= 0x300 && cp <= 0x36f) || (cp >= 0x1f3fb && cp <= 0x1f3ff)
      ? 0
      : (v.getUint16(t.hmtx + Math.min(gid(cp), nH - 1) * 4) / upm) * 100;
  tables.set(font, fn);
  return fn;
}

class NeedFonts extends Error {
  constructor(readonly fonts: string[]) {
    super("fonts");
  }
}

let fetchFont: (name: string) => Promise<Uint8Array>;
let wasmReady = false;
export function setupCanvas(wasm: WebAssembly.Module | BufferSource, loader: typeof fetchFont) {
  fetchFont = loader;
  return wasmReady
    ? Promise.resolve()
    : initWasm(wasm as never)
        .catch((e: Error) => {
          if (!/Already initialized/i.test(e.message)) throw e;
        })
        .then(() => void (wasmReady = true));
}

/** يشغل دالة رسم، وإذا احتاجت خط ما محمّل يحمله ويعيدها */
export async function draw<T>(fn: () => T): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (e) {
      if (!(e instanceof NeedFonts) || i > 6) throw e;
      await Promise.all(
        e.fonts.filter((f) => !loaded.has(f)).map(async (f) => void loaded.set(f, await fetchFont(f))),
      );
    }
  }
}

function fontBuffers(names: Iterable<string>): Uint8Array[] {
  const list = [...names];
  const missing = list.filter((n) => !loaded.has(n));
  if (missing.length) throw new NeedFonts(missing);
  return list.map((n) => loaded.get(n)!);
}
const cairo = (weight: number): FontName => (weight >= 900 ? "Cairo_900Black" : weight >= 700 ? "Cairo_700Bold" : "Cairo_500Medium");

// ───────────── القياس ─────────────
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
interface Box {
  l: number;
  r: number;
  a: number;
  d: number;
}
const boxes = new Map<string, Box>();

function ink(text: string, weight: number): Box {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="9000" height="400"><text x="500" y="200" font-family="Cairo" font-weight="${weight}" font-size="100" xml:space="preserve">${esc(text)}</text></svg>`;
  const img = new Resvg(svg, { font: { fontBuffers: fontBuffers([cairo(weight)]), defaultFontFamily: "Cairo" } as never });
  const b = img.getBBox();
  const box = b ? { l: 500 - b.x, r: b.x + b.width - 500, a: 200 - b.y, d: b.y + b.height - 200 } : { l: 0, r: 0, a: 0, d: 0 };
  b?.free();
  img.free();
  return box;
}
const embed = (r: Run) => (r.level % 2 ? "\u202b" + r.text + "\u202c" : r.text);

/** عرض القطعة كامل ويا المسافات (بحجم 100) */
function advance(run: Run, weight: number): number {
  if (run.font) {
    const adv = advances(run.font);
    return [...run.text].reduce((n, ch) => n + adv(ch.codePointAt(0)!), 0);
  }
  const key = "w" + weight + embed(run);
  let hit = boxes.get(key);
  if (!hit) {
    const both = ink("H" + embed(run) + "H", weight);
    const none = ink("HH", weight);
    boxes.set(key, (hit = { l: 0, r: both.l + both.r - none.l - none.r, a: 0, d: 0 }));
  }
  return hit.r;
}

/** حدود النص بحجم 100 حول نقطة المنتصف، ونضربها بالحجم المطلوب */
function measure(text: string, weight: number): Box {
  const key = weight + text;
  const hit = boxes.get(key);
  if (hit) return hit;
  if (boxes.size > 3000) boxes.clear();
  const list = runs(text);
  let box: Box = { l: 0, r: 0, a: 0, d: 0 };
  if (list.length === 1 && !list[0].font && text.trim()) {
    const b = ink(text, weight);
    const half = advance(list[0], weight) / 2;
    box = { ...b, l: b.l + half, r: b.r - half };
  } else if (list.length) {
    const w = list.reduce((n, x) => n + advance(x, weight), 0);
    box = { l: w / 2, r: w / 2, a: 75, d: 25 };
  }
  boxes.set(key, box);
  return box;
}

// ───────────── الصور ─────────────
export interface Image {
  width: number;
  height: number;
  uri: string;
}

function toBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

/** يقرأ أبعاد PNG أو JPEG من بداية الملف */
export function loadImage(data: Uint8Array): Image {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data[0] === 0x89 && data[1] === 0x50)
    return { width: v.getUint32(16), height: v.getUint32(20), uri: "data:image/png;base64," + toBase64(data) };
  if (data[0] === 0xff && data[1] === 0xd8) {
    let p = 2;
    while (p + 9 < data.length) {
      const m = data[p + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc)
        return { height: v.getUint16(p + 5), width: v.getUint16(p + 7), uri: "data:image/jpeg;base64," + toBase64(data) };
      p += 2 + v.getUint16(p + 2);
    }
  }
  throw new Error("صيغة صورة غير معروفة");
}

// ───────────── الرسم ─────────────
class Gradient {
  stops = "";
  constructor(readonly head: string, readonly tail: string) {}
  addColorStop(o: number, c: string) {
    const [col, op] = paint(c);
    this.stops += `<stop offset="${o}" stop-color="${col}" stop-opacity="${op}"/>`;
  }
}

function paint(c: string): [string, string] {
  const m = c.match(/^rgba\(([\d.]+),\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)\)$/);
  return m ? [`rgb(${m[1]},${m[2]},${m[3]})`, m[4]] : [c, "1"];
}

type Align = "left" | "right" | "center" | "start" | "end";
const defaults = () => ({
  m: [1, 0, 0, 1, 0, 0],
  groups: 0,
  fillStyle: "#000" as string | Gradient,
  strokeStyle: "#000" as string | Gradient,
  lineWidth: 1,
  lineCap: "butt",
  shadowColor: "",
  shadowBlur: 0,
  font: "400 10px Cairo",
  direction: "inherit" as "ltr" | "rtl" | "inherit",
  textAlign: "start" as Align,
  textBaseline: "alphabetic" as "alphabetic" | "middle",
  letterSpacing: "0px",
});
type State = ReturnType<typeof defaults>;
const f = (n: number) => String(Math.round(n * 100) / 100);
/** بُعد منتصف السطر عن خط الكتابة بخط كايرو */
const MIDDLE = 0.366;

export class SKRSContext2D {
  private out: string[] = [];
  private defs: string[] = [];
  private path = "";
  private stack: State[] = [];
  private s: State = defaults();
  private ids = 0;
  private fonts = new Set<string>();
  constructor(readonly W: number, readonly H: number) {}

  get fillStyle() { return this.s.fillStyle; }
  set fillStyle(v) { this.s.fillStyle = v; }
  get strokeStyle() { return this.s.strokeStyle; }
  set strokeStyle(v) { this.s.strokeStyle = v; }
  set lineWidth(v: number) { this.s.lineWidth = v; }
  set lineCap(v: string) { this.s.lineCap = v; }
  set shadowColor(v: string) { this.s.shadowColor = v; }
  set shadowBlur(v: number) { this.s.shadowBlur = v; }
  set font(v: string) { this.s.font = v; }
  set direction(v: State["direction"]) { this.s.direction = v; }
  set textAlign(v: Align) { this.s.textAlign = v; }
  set textBaseline(v: State["textBaseline"]) { this.s.textBaseline = v; }
  set letterSpacing(v: string) { this.s.letterSpacing = v; }

  save() {
    this.stack.push({ ...this.s, m: [...this.s.m] });
    this.s.groups = 0;
  }
  restore() {
    for (let i = 0; i < this.s.groups; i++) this.out.push("</g>");
    this.s = this.stack.pop() ?? defaults();
  }
  translate(x: number, y: number) {
    const m = this.s.m;
    m[4] += m[0] * x + m[2] * y;
    m[5] += m[1] * x + m[3] * y;
  }
  rotate(a: number) {
    const [A, B, C, D, E, F] = this.s.m;
    const c = Math.cos(a);
    const s = Math.sin(a);
    this.s.m = [A * c + C * s, B * c + D * s, C * c - A * s, D * c - B * s, E, F];
  }

  private full = 0;
  private corners = 0;
  beginPath() {
    this.path = "";
    this.full = 0;
  }
  moveTo(x: number, y: number) { this.path += `M${f(x)} ${f(y)}`; }
  lineTo(x: number, y: number) { this.path += `L${f(x)} ${f(y)}`; }
  closePath() { this.path += "Z"; }
  /** دوائر كاملة بس */
  arc(x: number, y: number, r: number, _a?: number, _b?: number) {
    this.path += `M${f(x - r)} ${f(y)}a${f(r)} ${f(r)} 0 1 0 ${f(2 * r)} 0a${f(r)} ${f(r)} 0 1 0 ${f(-2 * r)} 0Z`;
  }
  roundRect(x: number, y: number, w: number, h: number, r: number) {
    const k = Math.min(r, w / 2, h / 2);
    if (!x && !y && w === this.W && h === this.H) this.full = k;
    const a = `a${f(k)} ${f(k)} 0 0 1`;
    this.path += `M${f(x + k)} ${f(y)}h${f(w - 2 * k)}${a} ${f(k)} ${f(k)}v${f(h - 2 * k)}${a} ${f(-k)} ${f(k)}h${f(2 * k - w)}${a} ${f(-k)} ${f(-k)}v${f(2 * k - h)}${a} ${f(k)} ${f(-k)}Z`;
  }

  private tf() {
    const m = this.s.m;
    return m[0] === 1 && m[1] === 0 && !m[4] && !m[5] ? "" : ` transform="matrix(${m.map((n) => n.toFixed(5)).join(" ")})"`;
  }
  private color(kind: "fill" | "stroke", style: string | Gradient) {
    if (style instanceof Gradient) {
      const id = "g" + this.ids++;
      this.defs.push(`${style.head} id="${id}">${style.stops}${style.tail}`);
      return `${kind}="url(#${id})"`;
    }
    const [c, o] = paint(style);
    return `${kind}="${c}"${o === "1" ? "" : ` ${kind}-opacity="${o}"`}`;
  }
  /** توهج ناعم: طبقات حدود شفافة متداخلة، أسرع هواي من التمويه الحقيقي */
  private shadow() {
    const s = this.s;
    if (!s.shadowBlur || !s.shadowColor) return;
    const [c, o] = paint(s.shadowColor);
    const N = 9;
    const reach = s.shadowBlur * 1.05;
    let seen = 0;
    for (let i = N; i >= 1; i--) {
      const t = i / N;
      // الشفافية المطلوبة على هالبعد (منحني غاوسي)، ونضيف بس الفرق عن الطبقة الي قبلها
      const want = +o * 0.62 * Math.exp(-3.4 * t * t);
      const add = Math.max(0, 1 - (1 - want) / (1 - seen));
      seen = want;
      this.out.push(`<path d="${this.path}"${this.tf()} fill="none" stroke="${c}" stroke-opacity="${add.toFixed(4)}" stroke-width="${f(2 * reach * t)}" stroke-linejoin="round"/>`);
    }
  }
  fill() {
    this.shadow();
    this.out.push(`<path d="${this.path}"${this.tf()} ${this.color("fill", this.s.fillStyle)}/>`);
  }
  stroke() {
    this.out.push(`<path d="${this.path}"${this.tf()} fill="none" ${this.color("stroke", this.s.strokeStyle)} stroke-width="${this.s.lineWidth}" stroke-linecap="${this.s.lineCap}"/>`);
  }
  clip() {
    // قص الصورة كلها بزوايا دائرية: نغطي الزوايا بالنهاية بدل طبقة كاملة
    if (this.full) {
      this.corners = this.full;
      return;
    }
    const id = "c" + this.ids++;
    this.defs.push(`<clipPath id="${id}"><path d="${this.path}"${this.tf()}/></clipPath>`);
    this.out.push(`<g clip-path="url(#${id})">`);
    this.s.groups++;
  }
  fillRect(x: number, y: number, w: number, h: number) {
    this.out.push(`<rect x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(h)}"${this.tf()} ${this.color("fill", this.s.fillStyle)}/>`);
  }
  drawImage(img: Image, x: number, y: number, w: number, h: number) {
    this.out.push(`<image x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(h)}"${this.tf()} preserveAspectRatio="none" href="${img.uri}"/>`);
  }
  createLinearGradient(x1: number, y1: number, x2: number, y2: number) {
    return new Gradient(`<linearGradient gradientUnits="userSpaceOnUse" x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}"`, "</linearGradient>");
  }
  createRadialGradient(x: number, y: number, r0: number, _x: number, _y: number, r1: number) {
    const g = new Gradient(`<radialGradient gradientUnits="userSpaceOnUse" cx="${f(x)}" cy="${f(y)}" r="${f(r1)}"`, "</radialGradient>");
    const add = g.addColorStop.bind(g);
    g.addColorStop = (o, c) => add(Math.round((r0 + o * (r1 - r0)) / r1 * 1e4) / 1e4, c);
    return g;
  }

  private spec(): [number, number] {
    const m = this.s.font.match(/^(\d+) ([\d.]+)px/)!;
    return [+m[1], +m[2]];
  }
  measureText(text: string) {
    const [weight, size] = this.spec();
    const b = measure(text, weight);
    const k = size / 100;
    return {
      width: (b.l + b.r) * k,
      actualBoundingBoxLeft: b.l * k,
      actualBoundingBoxRight: b.r * k,
      actualBoundingBoxAscent: b.a * k,
      actualBoundingBoxDescent: b.d * k,
    };
  }
  fillText(text: string, x: number, y: number) {
    const [weight, size] = this.spec();
    this.fonts.add(cairo(weight));
    for (const n of extraFonts(text)) this.fonts.add(n);
    const s = this.s;
    const list = runs(text, s.direction === "rtl");
    const by = s.textBaseline === "middle" ? y + size * MIDDLE : y;
    const fill = this.color("fill", s.fillStyle);
    const solid = typeof s.fillStyle === "string" ? paint(s.fillStyle)[0] : "#fff";
    const spacing = s.letterSpacing === "0px" ? "" : ` letter-spacing="${s.letterSpacing}"`;
    const align = s.textAlign === "center" ? 0.5 : s.textAlign === "right" || s.textAlign === "end" ? 1 : 0;
    if (list.length === 1 && !list[0].font) {
      const anchor = ["start", "middle", "end"][align * 2];
      this.out.push(
        `<text x="${f(x)}" y="${f(by)}"${this.tf()} font-weight="${weight}" font-size="${f(size)}" text-anchor="${anchor}"${spacing} ${fill}>${esc(embed(list[0]))}</text>`,
      );
      return;
    }
    const widths = list.map((r) => (advance(r, weight) * size) / 100);
    let at = x - widths.reduce((a, b) => a + b, 0) * align;
    list.forEach((r, i) => {
      if (r.text.trim()) {
        // الخطوط الاحتياطية الخفيفة نثخنها شوية حتى تشبه كايرو الثقيل
        const thin = r.font?.includes("400") ? ` stroke="${solid}" stroke-width="${f(size * 0.035)}"` : "";
        const family = r.font ? ` font-family="${FAMILY[r.font]}"` : "";
        this.out.push(
          `<text x="${f(at)}" y="${f(by)}"${this.tf()}${family} font-weight="${weight}" font-size="${f(size)}"${thin} ${fill}>${esc(embed(r))}</text>`,
        );
      }
      at += widths[i];
    });
  }

  render(): Uint8Array {
    if (this.corners) {
      const { W, H, corners: k } = this;
      const a = `A${k} ${k} 0 0 0`;
      this.out.push(
        `<path fill="#000" d="M0 0H${k}${a} 0 ${k}ZM${W} 0V${k}${a} ${W - k} 0ZM${W} ${H}H${W - k}${a} ${W} ${H - k}ZM0 ${H}V${H - k}${a} ${k} ${H}Z"/>`,
      );
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${this.W}" height="${this.H}" font-family="Cairo" xml:space="preserve"><defs>${this.defs.join("")}</defs>${this.out.join("")}</svg>`;
    const img = new Resvg(svg, { font: { fontBuffers: fontBuffers(this.fonts), defaultFontFamily: "Cairo" } as never });
    const r = img.render();
    const png = r.asPng();
    r.free();
    img.free();
    return png;
  }
}

export function createCanvas(w: number, h: number) {
  const ctx = new SKRSContext2D(w, h);
  return { width: w, height: h, getContext: (_: "2d") => ctx, toBuffer: (_: "image/png") => ctx.render() };
}
