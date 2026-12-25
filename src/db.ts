import { SCHEMA } from "./schema.js";

export interface UserStats {
  id: number; // Telegram user id
  name: string;
  username: string | null;
  gamesPlayed: number;
  wins: number;
  words: number;
  totalResponseMs: number;
  fastestMs: number | null;
  eliminations: number;
  /** سلسلة الفوز الحالية وأفضل سلسلة */
  winStreak: number;
  bestWinStreak: number;
  longestWord: string | null;
  longestWordLen: number;
  bestWordsInGame: number;
  /** فوز بدون استخدام بطاقة التخطي */
  flawlessWins: number;
  /** فوز بجولة بيها 8 لاعبين أو أكثر */
  bigWins: number;
  skipsUsed: number;
  /** الألقاب المحصلة */
  titles: string[];
}

export interface GameRecord {
  chatId: number;
  ownerId: number;
  players: number[];
  winnerId: number | null;
  winnerIds: number[];
  mode: "solo" | "team" | "duel";
  words: { userId: number; word: string; ms: number }[];
  startedAt: number;
  endedAt: number;
}

let db: D1Database;
export const useDb = (d: D1Database) => void (db = d);
export const createTables = () => db.batch(SCHEMA.map((s) => db.prepare(s)));

type Row = Omit<UserStats, "titles"> & { titles: string };
const user = (r: Row): UserStats => ({ ...r, titles: JSON.parse(r.titles) as string[] });

export async function getUser(id: number): Promise<UserStats | null> {
  const r = await db.prepare("SELECT * FROM users WHERE id=?").bind(id).first<Row>();
  return r ? user(r) : null;
}

export async function getUsers(ids: number[]): Promise<Map<number, UserStats>> {
  if (!ids.length) return new Map();
  const { results } = await db
    .prepare(`SELECT * FROM users WHERE id IN (${ids.map(() => "?").join(",")})`)
    .bind(...ids)
    .all<Row>();
  return new Map(results.map((r) => [r.id, user(r)]));
}

export async function rankOf(wins: number): Promise<number> {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM users WHERE wins>?").bind(wins).first<{ n: number }>();
  return (r?.n ?? 0) + 1;
}

export async function topUsers(): Promise<{ id: number; name: string; wins: number }[]> {
  const q = "SELECT id,name,wins FROM users WHERE gamesPlayed>0 ORDER BY wins DESC, words DESC LIMIT 10";
  return (await db.prepare(q).all<{ id: number; name: string; wins: number }>()).results;
}

/** نتيجة لاعب بجولة وحدة: الأعداد تنجمع على القديم */
export interface PlayerResult {
  id: number;
  name: string;
  username?: string;
  won: boolean;
  words: number;
  totalMs: number;
  fastestMs: number | null;
  eliminated: boolean;
  skipsUsed: number;
  longestWord: string;
  longestWordLen: number;
  winStreak: number;
  flawless: boolean;
  big: boolean;
  titles: string[];
}

export async function saveGame(results: PlayerResult[], game: GameRecord): Promise<void> {
  const now = Date.now();
  const n = (b: boolean) => (b ? 1 : 0);
  await db.batch([
    ...results.map((r) =>
      db
        .prepare(
          `INSERT INTO users(id,name,username,gamesPlayed,wins,words,totalResponseMs,fastestMs,eliminations,winStreak,bestWinStreak,
             longestWord,longestWordLen,bestWordsInGame,flawlessWins,bigWins,skipsUsed,titles,createdAt,updatedAt)
           VALUES(?1,?2,?3,1,?4,?5,?6,?7,?8,?9,?9,?10,?11,?5,?12,?13,?14,?15,?16,?16)
           ON CONFLICT(id) DO UPDATE SET name=?2, username=?3, gamesPlayed=gamesPlayed+1, wins=wins+?4, words=words+?5,
             totalResponseMs=totalResponseMs+?6, fastestMs=MIN(COALESCE(fastestMs,?7),COALESCE(?7,fastestMs)),
             eliminations=eliminations+?8, winStreak=?9, bestWinStreak=MAX(bestWinStreak,?9),
             longestWord=CASE WHEN ?11>longestWordLen THEN ?10 ELSE longestWord END, longestWordLen=MAX(longestWordLen,?11),
             bestWordsInGame=MAX(bestWordsInGame,?5), flawlessWins=flawlessWins+?12, bigWins=bigWins+?13,
             skipsUsed=skipsUsed+?14, titles=?15, updatedAt=?16`,
        )
        .bind(
          r.id, r.name, r.username ?? null, n(r.won), r.words, r.totalMs, r.fastestMs, n(r.eliminated), r.winStreak,
          r.longestWord || null, r.longestWordLen, n(r.flawless), n(r.big), r.skipsUsed, JSON.stringify(r.titles), now,
        ),
    ),
    db
      .prepare("INSERT INTO games(chatId,ownerId,winnerId,winnerIds,mode,players,words,startedAt,endedAt) VALUES(?,?,?,?,?,?,?,?,?)")
      .bind(
        game.chatId, game.ownerId, game.winnerId, JSON.stringify(game.winnerIds), game.mode,
        JSON.stringify(game.players), JSON.stringify(game.words), game.startedAt, game.endedAt,
      ),
  ]);
}

export async function getWord(key: string): Promise<boolean | null> {
  const r = await db.prepare("SELECT valid FROM words WHERE key=?").bind(key).first<{ valid: number }>();
  return r ? r.valid === 1 : null;
}

export async function putWord(key: string, valid: boolean, source: "ai" | "manual"): Promise<void> {
  const conflict = source === "ai" ? "DO NOTHING" : "DO UPDATE SET valid=excluded.valid, source=excluded.source, createdAt=excluded.createdAt";
  await db
    .prepare(`INSERT INTO words VALUES(?,?,?,?) ON CONFLICT(key) ${conflict}`)
    .bind(key, valid ? 1 : 0, source, Date.now())
    .run();
}

export async function getMeta(k: string): Promise<string | null> {
  return (await db.prepare("SELECT v FROM meta WHERE k=?").bind(k).first<{ v: string }>())?.v ?? null;
}
export async function setMeta(k: string, v: string): Promise<void> {
  await db.prepare("INSERT INTO meta VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(k, v).run();
}
