import { draw, type Image } from "./canvas.js";
import { InlineKeyboard, InputFile, type Api } from "grammy";
import type { ReactionTypeEmoji, User } from "grammy/types";
import {
  cleanWord,
  displayLetter,
  firstLetter,
  isArabicWord,
  lastLetter,
  normalizeWord,
  randomLetter,
} from "./arabic.js";
import { getAvatar } from "./avatar.js";
import { config, levelForTurn } from "./config.js";
import { getUsers, saveGame, type PlayerResult } from "./db.js";
import { renderLineup } from "./render/lineup.js";
import { renderTeams, renderTeamWinner, TEAM_STYLE, type TeamView } from "./render/teams.js";
import { renderTurn } from "./render/turn.js";
import { renderWinner } from "./render/winner.js";
import { earnedTitles, titleLabel, type Title } from "./titles.js";
import { isValidWord } from "./validator.js";

export interface Player {
  id: number;
  name: string;
  username?: string;
  avatar?: Image;
  alive: boolean;
  words: number;
  totalMs: number;
  fastestMs: number | null;
  eliminated: boolean;
  /** بطاقة التخطي: وحدة لكل لاعب بالجولة */
  skipCard: boolean;
  skipsUsed: number;
  longestWord: string;
  /** بوضع الفرق: 0 الفريق الأول، 1 الفريق الثاني */
  team?: 0 | 1;
}

/** فردي، فرق، أو تحدي 1 ضد 1 */
export type Mode = "solo" | "team" | "duel";
export const TEAM_MIN_PLAYERS = 4;

interface Turn {
  /** فردي/تحدي: اللاعب الي دوره */
  player?: Player;
  /** فرق: الفريق الي دوره (أي لاعب منه يكدر يجاوب) */
  team?: 0 | 1;
  letter: string;
  startedAt: number;
  deadline: number;
  timer?: ReturnType<typeof setTimeout>;
  /** عدد الكلمات الي دا تنفحص هسه */
  pending: number;
  expiredWhileChecking: boolean;
  done: boolean;
}

type State = "lobby" | "starting" | "playing" | "ended";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function displayName(u: Pick<User, "first_name" | "last_name">): string {
  return [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || "لاعب";
}

export function mention(p: { id: number; name: string }): string {
  return `<a href="tg://user?id=${p.id}">${escapeHtml(p.name)}</a>`;
}

/** الغرفة (Durable Object): وحدة لكل مجموعة، تحفظ الجولة وتوقظها بوقتها */
export interface Room {
  game: Game | null;
  save(): void;
}

type Subject = { player?: Player; team?: 0 | 1 };

export class Game {
  state: State = "lobby";
  readonly players = new Map<number, Player>();
  order: Player[] = [];
  lobbyMessageId?: number;
  private lobbyDeadline = 0;
  /** الدور الي دا يتجهز (صورته بعدها ما اندزت) */
  private next: { subject: Subject; letter: string } | null = null;
  /** الجولة رجعت من الذاكرة المحفوظة بعد إعادة تشغيل */
  private restored = false;
  private turn?: Turn;
  private turnNumber = 0;
  private usedWords = new Set<string>();
  private notes: string[] = [];
  private log: { userId: number; word: string; ms: number }[] = [];
  private startedAt = Date.now();
  /** null = صاحب الجولة بعده ما اختار النوع */
  mode: Mode | null = null;
  /** بوضع الفرق: بطاقة تخطي وحدة لكل فريق */
  private teamSkip: [boolean, boolean] = [true, true];

  constructor(
    private readonly api: Api,
    private readonly room: Room,
    readonly chatId: number,
    readonly owner: { id: number; name: string },
    mode: Mode | null = null,
  ) {
    this.mode = mode;
  }

  minPlayers(): number {
    return this.mode === "team" ? Math.max(TEAM_MIN_PLAYERS, config.minPlayers) : config.minPlayers;
  }

  // ───────────── اختيار نوع الجولة ─────────────

  private modeChoiceText(): string {
    return `🎮 ${mention(this.owner)} اختار نوع الجولة:\n\n👤 <b>فردي</b>: كل واحد يلعب لنفسه\n👥 <b>فرق</b>: فريقين، والبوت يوزعهم تلقائياً (أقل شي ${TEAM_MIN_PLAYERS} لاعبين)`;
  }

  private modeKeyboard(): InlineKeyboard {
    return new InlineKeyboard().text("👤 فردي", "g:mode:solo").text("👥 فرق", "g:mode:team");
  }

  async sendModeChoice(): Promise<void> {
    const msg = await this.api.sendMessage(this.chatId, this.modeChoiceText(), {
      parse_mode: "HTML",
      reply_markup: this.modeKeyboard(),
      link_preview_options: { is_disabled: true },
    });
    this.lobbyMessageId = msg.message_id;
    this.armLobbyTimeout();
  }

  /** صاحب الجولة اختار النوع: نحول نفس الرسالة لرسالة الانضمام */
  async chooseMode(mode: "solo" | "team"): Promise<void> {
    if (this.mode || this.state !== "lobby") return;
    this.mode = mode;
    await this.refreshLobby();
  }

  // ───────────── مرحلة الانضمام ─────────────

  addPlayer(u: User): "added" | "exists" | "full" {
    if (this.players.has(u.id)) return "exists";
    if (this.players.size >= config.maxPlayers) return "full";
    this.players.set(u.id, {
      id: u.id,
      name: displayName(u),
      username: u.username,
      alive: true,
      words: 0,
      totalMs: 0,
      fastestMs: null,
      eliminated: false,
      skipCard: true,
      skipsUsed: 0,
      longestWord: "",
    });
    return "added";
  }

  removePlayer(userId: number): boolean {
    return this.players.delete(userId);
  }

  lobbyText(): string {
    const list = [...this.players.values()].map(mention).join(" | ") || "—";
    const modeLine = this.mode === "team" ? "👥 النوع: <b>فرق</b> (البوت يوزع الفريقين تلقائياً)" : "👤 النوع: <b>فردي</b>";
    return (
      `🎮 تم بدء جولة بواسطة ${mention(this.owner)}\n` +
      `${modeLine}\n\n` +
      `👥 المشاركين: ${this.players.size}\n` +
      `${list}\n\n` +
      `⚡ اضغط «انضمام» علمود تشارك (الحد الأدنى ${this.minPlayers()} لاعبين)`
    );
  }

  lobbyKeyboard(): InlineKeyboard {
    return new InlineKeyboard()
      .text("✅ انضمام", "g:join")
      .text("🚪 مغادرة", "g:leave")
      .row()
      .text("▶️ بدء", "g:start")
      .text("🔁 إعادة النشر", "g:repost");
  }

  async sendLobby(): Promise<void> {
    const msg = await this.api.sendMessage(this.chatId, this.lobbyText(), {
      parse_mode: "HTML",
      reply_markup: this.lobbyKeyboard(),
      link_preview_options: { is_disabled: true },
    });
    this.lobbyMessageId = msg.message_id;
    this.armLobbyTimeout();
  }

  private refreshing = false;
  private dirty = false;
  /** تحديث رسالة الانضمام: وحدة وحدة، علمود ما يطلع عدد قديم إذا انضموا سوية */
  async refreshLobby(): Promise<void> {
    this.room.save();
    this.dirty = true;
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      while (this.dirty && this.lobbyMessageId && this.state === "lobby" && this.mode) {
        this.dirty = false;
        await this.api
          .editMessageText(this.chatId, this.lobbyMessageId, this.lobbyText(), {
            parse_mode: "HTML",
            reply_markup: this.lobbyKeyboard(),
            link_preview_options: { is_disabled: true },
          })
          .catch(() => {});
      }
    } finally {
      this.refreshing = false;
    }
  }

  async repostLobby(): Promise<void> {
    const old = this.lobbyMessageId;
    if (this.mode) await this.sendLobby();
    else await this.sendModeChoice();
    if (old) await this.api.deleteMessage(this.chatId, old).catch(() => {});
  }

  private armLobbyTimeout() {
    this.lobbyDeadline = Date.now() + config.lobbyTimeoutMs;
    this.room.save();
  }

  // ───────────── الحفظ والاستيقاظ ─────────────

  /** شنو الوقت الي لازم الغرفة تصحى بيه (احتياط، المؤقت العادي يشتغل قبله) */
  wakeAt(): number {
    if (this.state === "lobby") return this.lobbyDeadline;
    if (this.state === "playing" && this.turn && !this.turn.done) return this.turn.deadline + 1500;
    return Date.now() + 25_000;
  }

  async wake(): Promise<void> {
    const now = Date.now();
    if (this.state === "lobby") {
      if (now < this.lobbyDeadline - 100) return;
      this.dispose();
      if (this.lobbyMessageId)
        await this.api
          .editMessageText(this.chatId, this.lobbyMessageId, "⌛ انتهت مهلة الجولة لأن ما أحد بدأها.")
          .catch(() => {});
      return;
    }
    const again = this.restored;
    this.restored = false;
    if (this.state === "starting" && again) {
      this.state = "lobby";
      await this.start();
    } else if (this.state === "playing") {
      const t = this.turn;
      if (t && !t.done) {
        if (now > t.deadline + 1000) this.onTimeout(t);
      } else if (this.next && again) await this.beginTurn(this.next.subject, this.next.letter);
    }
  }

  snapshot() {
    const who = (x: Subject) => ({ player: x.player?.id, team: x.team });
    return {
      state: this.state,
      owner: this.owner,
      mode: this.mode,
      players: [...this.players.values()].map(({ avatar: _, ...p }) => p),
      order: this.order.map((p) => p.id),
      lobbyMessageId: this.lobbyMessageId,
      lobbyDeadline: this.lobbyDeadline,
      turnNumber: this.turnNumber,
      usedWords: [...this.usedWords],
      notes: this.notes,
      log: this.log,
      startedAt: this.startedAt,
      teamSkip: this.teamSkip,
      turn: this.turn && !this.turn.done
        ? { ...who(this.turn), letter: this.turn.letter, startedAt: this.turn.startedAt, deadline: this.turn.deadline }
        : null,
      next: this.next ? { ...who(this.next.subject), letter: this.next.letter } : null,
    };
  }

  static restore(api: Api, room: Room, chatId: number, s: ReturnType<Game["snapshot"]>): Game {
    const g = new Game(api, room, chatId, s.owner, s.mode);
    for (const p of s.players) g.players.set(p.id, p);
    const get = (id?: number) => (id === undefined ? undefined : g.players.get(id));
    g.state = s.state;
    g.order = s.order.map((id) => g.players.get(id)!);
    g.lobbyMessageId = s.lobbyMessageId;
    g.lobbyDeadline = s.lobbyDeadline;
    g.turnNumber = s.turnNumber;
    g.usedWords = new Set(s.usedWords);
    g.notes = s.notes;
    g.log = s.log;
    g.startedAt = s.startedAt;
    g.teamSkip = s.teamSkip;
    g.next = s.next ? { subject: { player: get(s.next.player), team: s.next.team }, letter: s.next.letter } : null;
    g.restored = true;
    if (s.turn) g.armTurn({ player: get(s.turn.player), team: s.turn.team }, s.turn.letter, s.turn.startedAt, s.turn.deadline);
    return g;
  }

  private armTurn(subject: Subject, letter: string, startedAt: number, deadline: number) {
    const turn: Turn = { ...subject, letter, startedAt, deadline, pending: 0, expiredWhileChecking: false, done: false };
    turn.timer = setTimeout(() => this.onTimeout(turn), Math.max(0, deadline - Date.now()));
    this.turn = turn;
  }

  private async loadAvatars(): Promise<void> {
    await Promise.all(
      this.order.filter((p) => !p.avatar).map(async (p) => void (p.avatar = await getAvatar(this.api, p.id, p.name))),
    );
  }

  // ───────────── بدء اللعبة ─────────────

  async start(): Promise<void> {
    if (this.state !== "lobby") return;
    this.state = "starting";
    this.startedAt = Date.now();
    this.room.save();

    if (this.lobbyMessageId) {
      const started =
        this.mode === "duel"
          ? `⚔️ بدأ التحدي بين ${[...this.players.values()].map(mention).join(" و ")}!`
          : `🎮 بدأت الجولة! عدد المشاركين: ${this.players.size}`;
      await this.api.editMessageText(this.chatId, this.lobbyMessageId, started, { parse_mode: "HTML" }).catch(() => {});
    }
    const wait = await this.api.sendMessage(this.chatId, "⏳ يتم توزيع الأدوار، انتظر قليلاً...");

    // توزيع عشوائي (Fisher–Yates)
    const order = [...this.players.values()];
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    if (this.mode === "team") {
      // نقسمهم فريقين بالتساوي، والأدوار بالتناوب: فريق أول، فريق ثاني، فريق أول...
      const t0 = order.filter((_, i) => i % 2 === 0);
      const t1 = order.filter((_, i) => i % 2 === 1);
      t0.forEach((p) => (p.team = 0));
      t1.forEach((p) => (p.team = 1));
      const alt: Player[] = [];
      for (let i = 0; i < Math.max(t0.length, t1.length); i++) {
        if (t0[i]) alt.push(t0[i]);
        if (t1[i]) alt.push(t1[i]);
      }
      this.order = alt;
    } else {
      this.order = order;
    }

    await this.loadAvatars();
    if (this.isOver()) return;

    const lv = levelForTurn(0);
    let image: Uint8Array;
    let caption: string;
    if (this.mode === "team") {
      const views = this.teamViews();
      image = await draw(() => renderTeams(views, lv.name, lv.color));
      caption =
        "📋 <b>توزيع الفرق</b>\n\n" +
        ([0, 1] as const)
          .map(
            (t) =>
              `${TEAM_STYLE[t].emoji} <b>${TEAM_STYLE[t].name}</b>\n` +
              this.order
                .filter((p) => p.team === t)
                .map((p) => mention(p))
                .join(" | "),
          )
          .join("\n\n") +
        "\n\n🔗 الدور للفريق كله: أي لاعب يكتب كلمة صحيحة تعبر للفريق الثاني.\n🃏 لكل فريق بطاقة تخطي وحدة، والفريق الي يخلص وقته بدون بطاقة يخسر!";
    } else {
      image = await draw(() =>
        renderLineup(
          this.order.map((p) => ({ name: p.name, avatar: p.avatar! })),
          lv.name,
          lv.color,
        ),
      );
      caption =
        (this.mode === "duel" ? "⚔️ <b>تحدي</b>\n\n" : "📋 <b>ترتيب اللاعبين</b>\n\n") +
        this.order.map((p, i) => `${i + 1}. ${mention(p)}`).join("\n") +
        "\n\n🔗 كمّل من آخر حرف بكلمة اللاعب الي قبلك!";
    }
    await this.api.deleteMessage(this.chatId, wait.message_id).catch(() => {});
    await this.api.sendPhoto(this.chatId, new InputFile(image, "lineup.png"), {
      caption,
      parse_mode: "HTML",
    });

    this.state = "playing";
    this.next = { subject: this.mode === "team" ? { team: 0 } : { player: this.order[0] }, letter: randomLetter() };
    this.room.save();
    await sleep(3000);
    if (this.isOver()) return;
    await this.beginTurn(this.next.subject, this.next.letter);
  }

  private teamViews(alive = false): [TeamView, TeamView] {
    return ([0, 1] as const).map((t) => ({
      name: TEAM_STYLE[t].name,
      color: TEAM_STYLE[t].color,
      players: this.order
        .filter((p) => p.team === t && (!alive || p.alive))
        .map((p, i) => ({ name: p.name, avatar: p.avatar!, number: i + 1 })),
    })) as [TeamView, TeamView];
  }

  // ───────────── الأدوار ─────────────

  private isOver() {
    return this.state === "ended";
  }

  private alivePlayers() {
    return this.order.filter((p) => p.alive);
  }

  private nextAliveAfter(player: Player): Player {
    const idx = this.order.indexOf(player);
    for (let step = 1; step <= this.order.length; step++) {
      const p = this.order[(idx + step) % this.order.length];
      if (p.alive) return p;
    }
    return player;
  }

  private teamMembers(team: 0 | 1): Player[] {
    return this.order.filter((p) => p.team === team);
  }

  private async beginTurn(subject: Subject, letter: string): Promise<void> {
    if (this.isOver()) return;
    this.next = { subject, letter };
    this.room.save();
    await this.loadAvatars();
    const level = levelForTurn(this.turnNumber, this.mode === "team");
    const shown = displayLetter(letter);
    const { player, team } = subject;
    const style = team !== undefined ? TEAM_STYLE[team] : null;

    const image = await draw(() => renderTurn(
      style && team !== undefined
        ? {
            name: style.name,
            avatar: this.teamMembers(team)[0].avatar!,
            group: this.teamMembers(team).map((p) => p.avatar!),
            letter: shown,
            seconds: level.seconds,
            levelName: level.name,
            accent: level.color,
            number: 0,
            team: { name: style.name, color: style.color },
          }
        : {
            name: player!.name,
            avatar: player!.avatar!,
            letter: shown,
            seconds: level.seconds,
            levelName: level.name,
            accent: level.color,
            number: this.order.indexOf(player!) + 1,
          },
    ));

    const header = this.notes.length ? this.notes.join("\n") + "\n\n" : "";
    this.notes = [];
    const who = style ? `${style.emoji} <b>${style.name}</b>` : mention(player!);
    const caption = header + `🎯 ${who} • « <b>${shown}</b> » • ⏱ ${level.seconds} ث`;
    const hasCard = team !== undefined ? this.teamSkip[team] : player!.skipCard;

    try {
      await this.api.sendPhoto(this.chatId, new InputFile(image, "turn.png"), {
        caption,
        parse_mode: "HTML",
        reply_markup: hasCard ? new InlineKeyboard().text("🃏 تخطي", "g:skip").danger() : undefined,
      });
    } catch (err) {
      console.error("[Game] فشل إرسال الدور:", err);
    }
    if (this.isOver()) return;

    const startedAt = Date.now();
    this.next = null;
    this.armTurn(subject, letter, startedAt, startedAt + level.seconds * 1000 + config.graceMs);
    this.room.save();
  }

  /** هل هذا اللاعب يكدر يجاوب هسه؟ (رسائله تنحسب كلمات مو أوامر) */
  isCurrentPlayer(userId: number): boolean {
    const turn = this.turn;
    if (this.state !== "playing" || !turn || turn.done) return false;
    if (turn.team !== undefined) return this.players.get(userId)?.team === turn.team;
    return turn.player?.id === userId;
  }

  /** يستقبل رسائل المجموعة أثناء اللعب */
  async handleMessage(userId: number, messageId: number, text: string): Promise<void> {
    const turn = this.turn;
    if (!turn || !this.isCurrentPlayer(userId)) return;
    const p = this.players.get(userId)!;
    const receivedAt = Date.now();
    if (receivedAt > turn.deadline) return;

    const word = cleanWord(text);
    if (!word || /\s/.test(word) || !isArabicWord(word)) return; // مو كلمة عربية، نتجاهلها

    const key = normalizeWord(word);
    if (firstLetter(key) !== turn.letter || key.length < 2) {
      await this.react(messageId, "👎");
      return;
    }
    if (this.usedWords.has(key)) {
      await this.react(messageId, "🤔");
      return;
    }

    turn.pending++;
    let valid: boolean;
    try {
      valid = await isValidWord(key, word);
    } catch (err) {
      console.error("[Game] فشل فحص الكلمة:", err);
      valid = config.aiFailOpen;
    } finally {
      turn.pending--;
    }
    if (turn.done || this.isOver() || this.turn !== turn) return;

    if (!valid) {
      await this.react(messageId, "👎");
      if (turn.pending === 0 && (turn.expiredWhileChecking || Date.now() > turn.deadline)) await this.expire(turn);
      return;
    }

    // ✅ كلمة صحيحة (بالفرق: أول واحد يكتب كلمة صحيحة تنحسبله)
    turn.done = true;
    clearTimeout(turn.timer);
    const ms = receivedAt - turn.startedAt;
    p.words++;
    p.totalMs += ms;
    p.fastestMs = p.fastestMs === null ? ms : Math.min(p.fastestMs, ms);
    if ([...key].length > [...normalizeWord(p.longestWord)].length) p.longestWord = word;
    this.usedWords.add(key);
    this.log.push({ userId: p.id, word, ms });
    this.turnNumber++;
    void this.react(messageId, ms < 3000 ? "⚡" : "👍");

    this.notes.push(`✅ ${escapeHtml(p.name)}: <b>${escapeHtml(word)}</b> (${(ms / 1000).toFixed(1)} ث)`);
    const next = turn.team !== undefined ? { team: (1 - turn.team) as 0 | 1 } : { player: this.nextAliveAfter(p) };
    await this.beginTurn(next, lastLetter(key));
  }

  private onTimeout(turn: Turn) {
    if (turn.done || this.turn !== turn || this.isOver()) return;
    if (turn.pending > 0) {
      // في كلمة انكتبت قبل انتهاء الوقت وبعدها تنفحص؛ ننتظر النتيجة
      turn.expiredWhileChecking = true;
      return;
    }
    void this.expire(turn).catch((e) => console.error("[Game] خطأ بانتهاء الوقت:", e));
  }

  /** انتهى الوقت: إذا عنده بطاقة تخطي تنستخدم تلقائياً، وإلا يطلع (أو يخسر الفريق) */
  private async expire(turn: Turn): Promise<void> {
    if (turn.team !== undefined) {
      if (this.teamSkip[turn.team]) await this.skip(turn, true);
      else await this.teamLose(turn);
      return;
    }
    if (turn.player!.skipCard) await this.skip(turn, true);
    else await this.eliminate(turn);
  }

  /** ضغط زر التخطي */
  async useSkip(userId: number): Promise<string | null> {
    const turn = this.turn;
    if (this.state !== "playing" || !turn || turn.done) return "ماكو دور شغال هسه";
    if (!this.isCurrentPlayer(userId)) return "مو دورك ✋";
    const hasCard = turn.team !== undefined ? this.teamSkip[turn.team] : turn.player!.skipCard;
    if (!hasCard) return "البطاقة مستخدمة 🃏";
    if (turn.pending > 0) return "انتظر، في كلمة دا تنفحص ⏳";
    await this.skip(turn, false, this.players.get(userId));
    return null;
  }

  private async skip(turn: Turn, auto: boolean, by?: Player): Promise<void> {
    if (turn.done) return;
    turn.done = true;
    clearTimeout(turn.timer);
    this.turnNumber++;

    if (turn.team !== undefined) {
      const style = TEAM_STYLE[turn.team];
      this.teamSkip[turn.team] = false;
      if (by) by.skipsUsed++;
      this.notes.push(auto ? `⏰ ${style.emoji} تخطي تلقائي 🃏` : `🃏 ${mention(by!)} تخطى عن ${style.emoji}`);
      // نفس الحرف ينتقل للفريق الثاني
      await this.beginTurn({ team: (1 - turn.team) as 0 | 1 }, turn.letter);
      return;
    }

    const p = turn.player!;
    p.skipCard = false;
    p.skipsUsed++;
    this.notes.push(auto ? `⏰ ${mention(p)}: تخطي تلقائي 🃏` : `🃏 ${mention(p)} تخطى`);
    // نفس الحرف ينتقل للاعب الي بعده
    await this.beginTurn({ player: this.nextAliveAfter(p) }, turn.letter);
  }

  private async eliminate(turn: Turn): Promise<void> {
    if (turn.done) return;
    turn.done = true;
    clearTimeout(turn.timer);
    const p = turn.player!;
    p.alive = false;
    p.eliminated = true;
    this.turnNumber++;
    this.notes.push(`❌ طلع ${mention(p)}`);

    const alive = this.alivePlayers();
    if (alive.length <= 1) {
      await this.finish(alive[0] ? [alive[0]] : []);
      return;
    }
    await this.beginTurn({ player: this.nextAliveAfter(p) }, randomLetter());
  }

  /** بالفرق: خلص الوقت والبطاقة مستخدمة، فالفريق يخسر */
  private async teamLose(turn: Turn): Promise<void> {
    if (turn.done) return;
    turn.done = true;
    clearTimeout(turn.timer);
    const loser = turn.team!;
    const winner = (1 - loser) as 0 | 1;
    for (const p of this.teamMembers(loser)) {
      p.alive = false;
      p.eliminated = true;
    }
    this.notes.push(`❌ خلص وقت ${TEAM_STYLE[loser].emoji} ${TEAM_STYLE[loser].name}`);
    await this.finish(this.teamMembers(winner), winner);
  }

  // ───────────── النهاية ─────────────

  private async finish(winners: Player[], team?: 0 | 1): Promise<void> {
    if (this.isOver()) return;
    this.dispose();
    await this.loadAvatars();

    const notes = this.notes.length ? this.notes.join("\n") + "\n\n" : "";
    this.notes = [];
    const winner = winners.length === 1 && team === undefined ? winners[0] : null;

    if (team !== undefined && winners.length) {
      const style = TEAM_STYLE[team];
      const words = winners.reduce((a, p) => a + p.words, 0);
      const mvp = [...winners].sort((a, b) => b.words - a.words || a.totalMs - b.totalMs)[0];
      const caption =
        notes +
        `🏆 <b>فاز ${style.emoji} ${style.name}!</b>\n\n` +
        winners.map((p) => `• ${mention(p)} — ${p.words} كلمة`).join("\n") +
        `\n\n✍️ كلمات الفريق: ${words}\n` +
        (mvp.words ? `⭐ نجم الفريق: ${mention(mvp)}\n` : "") +
        `🔢 مجموع الكلمات بالجولة: ${this.log.length}`;
      const image = await draw(() => renderTeamWinner(this.teamViews()[team], mvp.words ? this.teamMembers(team).indexOf(mvp) : -1));
      await this.api
        .sendPhoto(this.chatId, new InputFile(image, "team-winner.png"), { caption, parse_mode: "HTML" })
        .catch((e) => console.error("[Game] فشل إرسال صورة الفريق الفائز:", e));
    } else if (winner) {
      const avg = winner.words ? (winner.totalMs / winner.words / 1000).toFixed(1) : "—";
      const fastest = winner.fastestMs !== null ? (winner.fastestMs / 1000).toFixed(1) : "—";
      const caption =
        notes +
        `🏆 <b>الفائز:</b> ${mention(winner)}\n\n` +
        `✍️ الكلمات: ${winner.words}\n` +
        `⚡ متوسط السرعة: ${avg} ث\n` +
        `🚀 أسرع إجابة: ${fastest} ث\n` +
        `🔢 مجموع الكلمات بالجولة: ${this.log.length}`;
      const image = await draw(() => renderWinner(winner.name, winner.avatar!));
      await this.api
        .sendPhoto(this.chatId, new InputFile(image, "winner.png"), { caption, parse_mode: "HTML" })
        .catch((e) => console.error("[Game] فشل إرسال صورة الفائز:", e));
    } else {
      await this.api.sendMessage(this.chatId, notes + "انتهت الجولة بدون فائز.", { parse_mode: "HTML" }).catch(() => {});
    }

    const newTitles = await this.saveResults(winners).catch((e) => {
      console.error("[DB] فشل حفظ النتائج:", e);
      return [] as { player: Player; titles: Title[] }[];
    });

    // تهاني الألقاب الجديدة: رسالة وحدة بعد نهاية الجولة
    if (newTitles.length) {
      const lines = newTitles.map(
        ({ player, titles }) =>
          `🎉 تهانينا ${mention(player)}! حصلت على ${titles.length > 1 ? "الألقاب" : "لقب"} ${titles
            .map((t) => `«${titleLabel(t)}»`)
            .join(" و ")}`,
      );
      await this.api
        .sendMessage(this.chatId, "🏅 <b>ألقاب جديدة</b>\n\n" + lines.join("\n") + "\n\nاكتب <b>الالقاب</b> علمود تشوف ألقابك", {
          parse_mode: "HTML",
        })
        .catch(() => {});
    }
  }

  /** يحفظ النتائج ويرجع الألقاب الجديدة لكل لاعب */
  private async saveResults(winners: Player[]): Promise<{ player: Player; titles: Title[] }[]> {
    const winnerIds = new Set(winners.map((w) => w.id));
    const ids = this.order.map((p) => p.id);
    const existing = await getUsers(ids);
    const newTitles: { player: Player; titles: Title[] }[] = [];

    const results = this.order.map((p): PlayerResult => {
      const old = existing.get(p.id);
      const won = winnerIds.has(p.id);
      const winStreak = won ? (old?.winStreak ?? 0) + 1 : 0;
      const longestWordLen = [...normalizeWord(p.longestWord)].length;
      const flawless = won && p.skipsUsed === 0;
      const big = won && this.order.length >= 8;
      const fastest = [p.fastestMs, old?.fastestMs].filter((x): x is number => x != null);
      const merged = {
        gamesPlayed: (old?.gamesPlayed ?? 0) + 1,
        wins: (old?.wins ?? 0) + (won ? 1 : 0),
        words: (old?.words ?? 0) + p.words,
        fastestMs: fastest.length ? Math.min(...fastest) : null,
        bestWinStreak: Math.max(old?.bestWinStreak ?? 0, winStreak),
        longestWordLen: Math.max(old?.longestWordLen ?? 0, longestWordLen),
        bestWordsInGame: Math.max(old?.bestWordsInGame ?? 0, p.words),
        flawlessWins: (old?.flawlessWins ?? 0) + (flawless ? 1 : 0),
        bigWins: (old?.bigWins ?? 0) + (big ? 1 : 0),
      };
      const had = old?.titles ?? [];
      const fresh = earnedTitles(merged).filter((t) => !had.includes(t.id));
      if (fresh.length) newTitles.push({ player: p, titles: fresh });
      const { id, name, username, words, totalMs, fastestMs, eliminated, skipsUsed, longestWord } = p;
      return {
        id, name, username, words, totalMs, fastestMs, eliminated, skipsUsed, longestWord,
        won, longestWordLen, winStreak, flawless, big, titles: [...had, ...fresh.map((t) => t.id)],
      };
    });
    await saveGame(results, {
      chatId: this.chatId,
      ownerId: this.owner.id,
      players: ids,
      winnerId: winners.length === 1 ? winners[0].id : null,
      winnerIds: [...winnerIds],
      mode: this.mode ?? "solo",
      words: this.log,
      startedAt: this.startedAt,
      endedAt: Date.now(),
    });
    return newTitles;
  }

  /** إيقاف الجولة يدوياً */
  async stop(byName: string): Promise<void> {
    const wasLobby = this.state === "lobby";
    this.dispose();
    if (wasLobby && this.lobbyMessageId) {
      await this.api.editMessageText(this.chatId, this.lobbyMessageId, "🛑 تم إلغاء الجولة.").catch(() => {});
    }
    await this.api
      .sendMessage(this.chatId, `🛑 تم إيقاف الجولة بواسطة ${escapeHtml(byName)}`, { parse_mode: "HTML" })
      .catch(() => {});
  }

  private dispose() {
    this.state = "ended";
    if (this.turn) {
      this.turn.done = true;
      clearTimeout(this.turn.timer);
    }
    if (this.room.game === this) this.room.game = null;
    this.room.save();
  }

  private async react(messageId: number, emoji: ReactionTypeEmoji["emoji"]) {
    await this.api
      .setMessageReaction(this.chatId, messageId, [{ type: "emoji", emoji }])
      .catch(() => {});
  }
}
