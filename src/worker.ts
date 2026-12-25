import { autoRetry } from "@grammyjs/auto-retry";
import { DurableObject } from "cloudflare:workers";
import { Bot } from "grammy";
import type { Update, UserFromGetMe } from "grammy/types";
import resvg from "@resvg/resvg-wasm/index_bg.wasm";
import { createCanvas, draw, loadImage, setupCanvas } from "./canvas.js";
import { config, LEVELS, loadConfig } from "./config.js";
import { createTables, getMeta, setMeta, useDb } from "./db.js";
import { Game } from "./game.js";
import { expireChallenge, registerHandlers, type BotRoom, type PendingChallenge } from "./handlers.js";
import { renderTurn } from "./render/turn.js";
import { inDictionary, useAssets } from "./validator.js";

interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ROOM: DurableObjectNamespace<GameRoom>;
  /** السر الوحيد المطلوب: ينضاف من لوحة Cloudflare */
  BOT_TOKEN?: string;
  ORIGIN: string;
}

function prepare(env: Env) {
  loadConfig(env);
  useDb(env.DB);
  useAssets(env.ASSETS);
}

/** غرفة وحدة لكل مجموعة: بيها الجولة والمؤقتات، وتنحفظ علمود ما تضيع إذا انعاد التشغيل */
export class GameRoom extends DurableObject<Env> implements BotRoom {
  game: Game | null = null;
  challenge: PendingChallenge | null = null;
  private bot?: Bot;
  private chatId = 0;
  private ready?: Promise<void>;

  private canvas() {
    return setupCanvas(resvg, async (name) => {
      const res = await this.env.ASSETS.fetch(`https://assets/fonts/${name}.ttf`);
      if (!res.ok) throw new Error(`خط ناقص: ${name}`);
      return new Uint8Array(await res.arrayBuffer());
    });
  }

  /** فحص بدون تيليجرام: صورة دور تجريبية، والقاموس */
  async check(): Promise<{ png: Uint8Array; words: boolean[] }> {
    prepare(this.env);
    await this.canvas();
    const c = await draw(() => {
      const k = createCanvas(256, 256);
      const x = k.getContext("2d");
      x.fillStyle = "#6ec9cb";
      x.fillRect(0, 0, 256, 256);
      return loadImage(k.toBuffer("image/png"));
    });
    const [level] = LEVELS;
    const png = await draw(() =>
      renderTurn({ name: "علي 🔥 𝐀𝐋𝐈", avatar: c, letter: "أ", seconds: level.seconds, levelName: level.name, accent: level.color, number: 1 }),
    );
    return { png, words: await Promise.all(["طماطه", "اسد", "خفقثص"].map(inDictionary)) };
  }

  private boot(chatId?: number, me?: UserFromGetMe): Promise<void> {
    return (this.ready ??= this.load(chatId, me).catch((e) => {
      this.ready = undefined;
      throw e;
    }));
  }

  private async load(chatId?: number, me?: UserFromGetMe) {
    prepare(this.env);
    await this.canvas();
    const s = this.ctx.storage;
    if (chatId !== undefined && me) await s.put({ chatId, me });
    const saved = await s.get(["chatId", "me", "game", "challenge"]);
    this.chatId = saved.get("chatId") as number;
    const bot = new Bot(config.botToken, { botInfo: saved.get("me") as UserFromGetMe, client: { apiRoot: config.apiRoot } });
    bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 10 }));
    registerHandlers(bot, this);
    this.bot = bot;
    this.challenge = (saved.get("challenge") as PendingChallenge | undefined) ?? null;
    const game = saved.get("game") as ReturnType<Game["snapshot"]> | undefined;
    if (game) this.game = Game.restore(bot.api, this, this.chatId, game);
  }

  async update(update: Update, chatId: number, me: UserFromGetMe): Promise<void> {
    await this.boot(chatId, me);
    try {
      await this.bot!.handleUpdate(update);
    } catch (e) {
      const cause = (e as { error?: unknown }).error ?? e;
      console.error("[Bot]", cause instanceof Error ? (cause.stack ?? cause.message) : String(cause));
    }
  }

  save(): void {
    const s = this.ctx.storage;
    if (this.game) void s.put("game", this.game.snapshot());
    else void s.delete("game");
    if (this.challenge) void s.put("challenge", this.challenge);
    else void s.delete("challenge");
    const times = [this.game?.wakeAt(), this.challenge?.deadline].filter((t): t is number => t !== undefined);
    if (times.length) void s.setAlarm(Math.min(...times));
    else void s.deleteAlarm();
  }

  background(p: Promise<unknown>): void {
    this.ctx.waitUntil(p.catch((e) => console.error("[Game]", e instanceof Error ? (e.stack ?? e.message) : String(e))));
  }

  override async alarm(): Promise<void> {
    await this.boot();
    const ch = this.challenge;
    if (ch && Date.now() >= ch.deadline - 100) {
      this.challenge = null;
      await expireChallenge(this.bot!.api, this.chatId, ch);
    }
    await this.game?.wake();
    this.save();
  }
}

// ───────────── الربط مع تيليجرام ─────────────
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha = async (s: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));

/** تيليجرام أحياناً ما يلكه عنوان workers.dev الجديد، فننطيه رقم الـ IP مباشرة */
async function setWebhook(bot: Bot, env: Env, secret: string): Promise<void> {
  const url = env.ORIGIN + "/hook";
  const options = {
    secret_token: secret,
    max_connections: 40,
    allowed_updates: ["message", "callback_query"] as const,
  };
  try {
    await bot.api.setWebhook(url, options);
    await setMeta("hook_ip", "");
  } catch (e) {
    if (!/resolve/i.test(String(e))) throw e;
    const dns = await fetch(`https://cloudflare-dns.com/dns-query?type=A&name=${new URL(env.ORIGIN).hostname}`, {
      headers: { accept: "application/dns-json" },
    }).then((r) => r.json<{ Answer?: { type: number; data: string }[] }>());
    const ip = dns.Answer?.find((a) => a.type === 1)?.data;
    if (!ip) throw e;
    await new Promise((r) => setTimeout(r, 1500));
    await bot.api.setWebhook(url, { ...options, ip_address: ip });
    await setMeta("hook_ip", ip);
  }
}

/** يربط البوت وحده أول ما ينضاف التوكن أو يتغير */
async function connect(env: Env): Promise<string> {
  prepare(env);
  await createTables();
  if (!config.botToken) return "بعده ينتظر BOT_TOKEN";
  const mark = "1:" + (await sha(config.botToken + env.ORIGIN)).slice(0, 16);
  if ((await getMeta("hook")) === mark) return "البوت شغال";
  const bot = new Bot(config.botToken, { client: { apiRoot: config.apiRoot } });
  bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 10 }));
  const me = await bot.api.getMe();
  const secret = crypto.randomUUID().replace(/-/g, "");
  await setMeta("me", JSON.stringify(me));
  await setMeta("secret", secret);
  await setWebhook(bot, env, secret);
  await bot.api.setMyCommands(
    [
      { command: "start", description: "رسالة الترحيب" },
      { command: "help", description: "شرح اللعبة" },
      { command: "stats", description: "إحصائياتي" },
    ],
    { scope: { type: "all_private_chats" } },
  );
  await bot.api.setMyCommands(
    [
      { command: "help", description: "شرح اللعبة" },
      { command: "stats", description: "إحصائياتي" },
    ],
    { scope: { type: "all_group_chats" } },
  );
  await setMeta("hook", mark);
  console.log(`✔ البوت شغال: @${me.username}`);
  return "البوت شغال";
}

let auth: { secret: string; me: UserFromGetMe } | null = null;

export default {
  async fetch(req, env, ctx) {
    const path = new URL(req.url).pathname;
    if (path === "/hook" && req.method === "POST") {
      const given = req.headers.get("x-telegram-bot-api-secret-token") ?? "";
      if (!auth || auth.secret !== given) {
        prepare(env);
        const [secret, me] = await Promise.all([getMeta("secret"), getMeta("me")]);
        auth = secret && me ? { secret, me: JSON.parse(me) as UserFromGetMe } : null;
      }
      if (!auth || (await sha(auth.secret)) !== (await sha(given))) return new Response("no", { status: 403 });
      const update = await req.json<Update>();
      const chat = update.message?.chat ?? update.callback_query?.message?.chat;
      if (chat && chat.type !== "channel") {
        const room = env.ROOM.get(env.ROOM.idFromName(String(chat.id)));
        ctx.waitUntil(room.update(update, chat.id, auth.me).catch((e) => console.error("[Room]", String(e))));
      }
      return new Response("ok");
    }
    if (path === "/check") {
      // المفتاح ينحط يدوياً بجدول meta وقت الفحص بس
      useDb(env.DB);
      const key = await getMeta("check_key").catch(() => null);
      if (!key || key !== new URL(req.url).searchParams.get("key")) return new Response("not found", { status: 404 });
      const { png, words } = await env.ROOM.get(env.ROOM.idFromName("check")).check();
      return new Response(png, { headers: { "content-type": "image/png", "x-words": words.join() } });
    }
    if (path === "/") {
      const status = await connect(env).catch((e) => {
        console.error("[Connect]", String(e));
        return "صار خطأ بالربط، راح تنعاد المحاولة خلال دقيقة";
      });
      return new Response(`لعبة التمرير: ${status}`, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    return new Response("not found", { status: 404 });
  },

  async scheduled(event, env) {
    await connect(env);
    // إذا الربط كان برقم IP نجرب الاسم العادي كل ساعة
    if (config.botToken && new Date(event.scheduledTime).getUTCMinutes() === 7 && (await getMeta("hook_ip"))) {
      const secret = await getMeta("secret");
      if (secret) await setWebhook(new Bot(config.botToken, { client: { apiRoot: config.apiRoot } }), env, secret);
    }
  },
} satisfies ExportedHandler<Env>;
