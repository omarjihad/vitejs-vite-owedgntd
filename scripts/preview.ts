// يولد صور تجريبية بمجلد preview/ علمود تشوف التصميم بدون تشغيل البوت
import fs from "node:fs";
import { createCanvas, draw, loadImage, setupCanvas } from "../src/canvas.js";
await setupCanvas(fs.readFileSync("node_modules/@resvg/resvg-wasm/index_bg.wasm"), async (f) => new Uint8Array(fs.readFileSync(`assets/fonts/${f}.ttf`)));
const timed = async (name: string, fn: () => Uint8Array) => {
  await draw(fn);
  const t = performance.now();
  const out = await draw(fn);
  console.log(name, Math.round(performance.now() - t) + "ms", Math.round(out.length / 1024) + "KB");
  fs.writeFileSync(`preview/${name}.png`, out);
};
const { safeName, FONT }  = await import("../src/render/common.js");
const { renderLineup } = await import("../src/render/lineup.js");
const { renderTurn } = await import("../src/render/turn.js");
const { renderWinner } = await import("../src/render/winner.js");

const fake = (color: string, letter: string) => draw(() => {
  const c = createCanvas(256, 256);
  const g = c.getContext("2d");
  g.fillStyle = color;
  g.fillRect(0, 0, 256, 256);
  g.fillStyle = "#fff";
  g.font = `700 120px ${FONT}`;
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(letter, 128, 134);
  return loadImage(c.toBuffer("image/png"));
});

const names = ["𝙸𝙲 • 𝐷𝑒𝑚𝑜𝑛", "𝐒𝐀𝐒𝐔𝐊𝐄 🝁 MF", "BARON !", "علي الكرار 🔥", "ome3jiha6", "مستر مياو", "ꪜ Ismael", "Abdo", "حيدر", "xzsy11", "RT"];
const colors = ["#e17076", "#faa774", "#a695e7", "#7bc862", "#6ec9cb", "#65aadd", "#ee7aae"];
const players = await Promise.all(names.map(async (name, i) => ({ name, avatar: await fake(colors[i % 7], [...safeName(name)][0]) })));
fs.mkdirSync("preview", { recursive: true });
const { LEVELS } = await import("../src/config.js");
await timed("lineup", () => renderLineup(players, LEVELS[0].name, LEVELS[0].color));
const letters = ["خ", "ب", "ج"];
for (const [i, lv] of LEVELS.entries())
  await timed(`turn-${i + 1}`, () => renderTurn({ ...players[i], letter: letters[i], seconds: lv.seconds, levelName: lv.name, accent: lv.color, number: i + 1 }));
await timed("winner", () => renderWinner(players[2].name, players[2].avatar));
console.log("✔ preview/");

const { renderStats } = await import("../src/render/stats.js");
await timed("stats", () =>
  renderStats({
    name: players[1].name,
    avatar: players[1].avatar,
    title: "🥇 البطل",
    titlesEarned: 6,
    titlesTotal: 15,
    rank: 3,
    tiles: [
      { icon: "🎮", label: "الجولات", value: "42", color: "#65aadd" },
      { icon: "🏆", label: "الفوز", value: "12", color: "#c9922b" },
      { icon: "📈", label: "نسبة الفوز", value: "29%", color: "#2ecc71" },
      { icon: "✍️", label: "الكلمات الصحيحة", value: "318", color: "#a695e7" },
      { icon: "⚡", label: "متوسط السرعة", value: "3.4 ث", color: "#f5a623" },
      { icon: "🚀", label: "أسرع إجابة", value: "0.9 ث", color: "#6ec9cb" },
      { icon: "🔥", label: "أفضل سلسلة فوز", value: "3", color: "#ee7aae" },
      { icon: "💀", label: "مرات الإقصاء", value: "30", color: "#e8493f" },
    ],
  }),
);
console.log("✔ preview/stats.png");

const { renderTeams, renderTeamWinner, TEAM_STYLE } = await import("../src/render/teams.js");
const team = (t: 0 | 1, idx: number[]) => ({
  name: TEAM_STYLE[t].name,
  color: TEAM_STYLE[t].color,
  players: idx.map((i) => ({ name: players[i].name, avatar: players[i].avatar, number: i + 1 })),
});
const t1 = team(0, [0, 2, 4, 6, 8]);
const t2 = team(1, [1, 3, 5, 7]);
await timed("teams", () => renderTeams([t1, t2], LEVELS[0].name, LEVELS[0].color));
await timed("team-winner", () => renderTeamWinner(t1, 2));
await timed("turn-team", () =>
  renderTurn({ name: t1.name, avatar: players[0].avatar, group: t1.players.map((p) => p.avatar), letter: "ر", seconds: 2.3, levelName: "المستوى الأسطوري", accent: "#d946ef", number: 0, team: { name: t1.name, color: t1.color } }),
);
console.log("✔ preview/teams.png");

const { renderTitles } = await import("../src/render/titles.js");
const { TITLES } = await import("../src/titles.js");
const demo = { gamesPlayed: 30, wins: 4, words: 240, fastestMs: 1500, bestWinStreak: 2, longestWordLen: 9, bestWordsInGame: 7, flawlessWins: 1, bigWins: 0 };
await timed("titles", () =>
  renderTitles(players[1].name, players[1].avatar, TITLES.map((t) => { const [current, target] = t.progress(demo as any); return { emoji: t.emoji, name: t.name, how: t.how, earned: current >= target, current, target }; })),
);
console.log("✔ preview/titles.png");
