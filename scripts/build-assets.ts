// يجهز ملفات الخطوط والقاموس بمجلد static/ قبل النشر (يشتغل تلقائياً من wrangler)
import fs from "node:fs";
import zlib from "node:zlib";
import { cleanWord, isArabicWord, normalizeWord } from "../src/arabic.js";
import { shardOf, SHARDS } from "../src/shard.js";

const words = new Set(zlib.gunzipSync(fs.readFileSync("assets/words/ar.txt.gz")).toString("utf8").split("\n").filter(Boolean));
let extra = 0;
for (const file of fs.readdirSync("assets/words/extra")) {
  if (!file.endsWith(".txt")) continue;
  for (const line of fs.readFileSync("assets/words/extra/" + file, "utf8").split("\n")) {
    if (line.trim().startsWith("#")) continue;
    for (const token of line.split(/\s+/)) {
      const word = cleanWord(token);
      if (!word || !isArabicWord(word)) continue;
      const key = normalizeWord(word);
      if (key.length < 2) continue;
      if (!words.has(key)) extra++;
      words.add(key);
      // الأسماء والكلمات بدون "ال" نضيفها وياها هم (مثلاً: زرافة ← الزرافة)
      if (!key.startsWith("ال")) words.add("ال" + key);
    }
  }
}
const shards: string[][] = Array.from({ length: SHARDS }, () => []);
for (const w of words) shards[shardOf(w)].push(w);
fs.rmSync("static", { recursive: true, force: true });
fs.mkdirSync("static/w", { recursive: true });
fs.mkdirSync("static/fonts", { recursive: true });
shards.forEach((s, i) => fs.writeFileSync(`static/w/${i}.txt`, s.join("\n")));
for (const f of fs.readdirSync("assets/fonts")) if (f.endsWith(".ttf")) fs.copyFileSync("assets/fonts/" + f, "static/fonts/" + f);
console.log(`✔ القاموس: ${words.size} كلمة (${extra} من القوائم الإضافية)، أكبر ملف ${Math.max(...shards.map((s) => s.length))} كلمة`);
