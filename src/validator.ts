import Anthropic from "@anthropic-ai/sdk";
import { config } from "./config.js";
import { getWord, putWord } from "./db.js";
import { SHARDS, shardOf } from "./shard.js";

/**
 * فحص الكلمات (مجاني بالكامل بشكل افتراضي):
 * 1) ذاكرة مؤقتة داخل البرنامج (فورية)
 * 2) قاعدة D1: الكلمات الي ضافها أو حذفها المشرفين، ونتائج الذكاء الاصطناعي السابقة
 * 3) القاموس العربي المدمج (~370 ألف كلمة) — ملفات static/w الي يجهزها scripts/build-assets.ts
 * 4) الذكاء الاصطناعي (Claude) — اختياري، بس إذا حطيت ANTHROPIC_API_KEY
 */
let assets: Fetcher;
export const useAssets = (a: Fetcher) => void (assets = a);
const shards = new Map<number, Set<string>>();

export async function inDictionary(key: string): Promise<boolean> {
  const id = shardOf(key);
  let set = shards.get(id);
  if (!set) {
    const res = await assets.fetch(`https://assets/w/${id}.txt`);
    if (!res.ok) throw new Error(`القاموس: ${res.status}`);
    set = new Set((await res.text()).split("\n"));
    if (shards.size >= SHARDS / 4) shards.delete(shards.keys().next().value!);
    shards.set(id, set);
  }
  return set.has(key);
}

const memory = new Map<string, boolean>();
const MEMORY_LIMIT = 20_000;
let client: Anthropic | null = null;

const SYSTEM_PROMPT = `You judge words for an Arabic word-chain game played by Iraqi and Arab players.
Decide whether the given text is a real, meaningful Arabic word.
Accept: Modern Standard Arabic nouns, verbs (any conjugation), adjectives, plurals, words with attached pronouns or the article "ال", well-known proper nouns (countries, cities, famous people, common first names), and widely used colloquial/Iraqi words.
Reject: random letter sequences, misspellings that change the word into nonsense, meaningless repetitions, and incomplete fragments.
Spelling variations of hamza (أ/إ/ا/ء) and taa marbuta vs haa (ة/ه) and alif maqsura vs yaa (ى/ي) are acceptable.`;

function remember(key: string, valid: boolean) {
  if (memory.size >= MEMORY_LIMIT) {
    const oldest = memory.keys().next().value;
    if (oldest !== undefined) memory.delete(oldest);
  }
  memory.set(key, valid);
}

async function askAi(word: string): Promise<boolean | null> {
  if (!config.aiEnabled) return null;
  client ??= new Anthropic({ apiKey: config.aiKey, maxRetries: 0 });
  try {
    const response = await client.beta.messages.create(
      {
        model: config.aiModel,
        max_tokens: 2048,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: {
          effort: "low",
          format: {
            type: "json_schema",
            schema: {
              type: "object",
              properties: { valid: { type: "boolean" } },
              required: ["valid"],
              additionalProperties: false,
            },
          },
        },
        system: SYSTEM_PROMPT,
        messages: [{ role: "user", content: `Word: ${word}` }],
      },
      { timeout: config.aiTimeoutMs },
    );

    if (response.stop_reason === "refusal") return null;
    for (const block of response.content) {
      if (block.type === "text") {
        const parsed = JSON.parse(block.text) as { valid?: unknown };
        if (typeof parsed.valid === "boolean") return parsed.valid;
      }
    }
    return null;
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) {
      console.warn("[AI] تجاوز حد الطلبات");
    } else if (err instanceof Anthropic.APIConnectionTimeoutError) {
      console.warn("[AI] انتهت مهلة الطلب:", word);
    } else if (err instanceof Anthropic.APIError) {
      console.error("[AI] خطأ من الـ API:", err.status, err.message);
    } else {
      console.error("[AI] خطأ غير متوقع:", err);
    }
    return null;
  }
}

async function lookup(key: string, original: string): Promise<boolean> {
  const [cached, known] = await Promise.all([
    getWord(key).catch((err) => {
      console.error("[DB] فشل قراءة الكلمة:", err);
      return null;
    }),
    inDictionary(key),
  ]);
  if (cached !== null) return cached;
  if (known) return true;
  if (!config.aiEnabled) return false;

  const verdict = await askAi(original);
  // ما قدرنا نتأكد: ما نخزن النتيجة، ونطبق السياسة المختارة
  if (verdict === null) return config.aiFailOpen;
  await putWord(key, verdict, "ai").catch((err) => console.error("[DB] فشل حفظ الكلمة:", err));
  return verdict;
}

/** @param key الشكل الموحد للكلمة  @param original الكلمة كما كتبها اللاعب */
export async function isValidWord(key: string, original: string): Promise<boolean> {
  const hit = memory.get(key);
  if (hit !== undefined) return hit;
  const valid = await lookup(key, original);
  // الكلمات المرفوضة ما نخزنها، لأن المشرف ممكن يضيفها من مجموعة ثانية
  if (valid) remember(key, valid);
  return valid;
}

/** إضافة كلمة يدوياً (valid=true) أو منعها (valid=false) */
export async function setWord(key: string, valid: boolean): Promise<void> {
  await putWord(key, valid, "manual");
  if (valid) remember(key, valid);
  else memory.delete(key);
}
