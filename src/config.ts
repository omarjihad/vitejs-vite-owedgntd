/** إعدادات البوت: القيم تجي من wrangler.jsonc (vars) ومن الأسرار بلوحة Cloudflare */
export const config = {
  botToken: "",
  /** يتغير بس وقت الفحص المحلي */
  apiRoot: "https://api.telegram.org",

  aiKey: "",
  aiEnabled: false,
  aiModel: "claude-haiku-4-5",
  aiFailOpen: true,
  aiTimeoutMs: 6000,

  /** أرقام حسابات مالكي البوت (يكدرون يضيفون ويحذفون كلمات) */
  adminIds: new Set<number>(),
  brandName: "كروب المشاهير",

  minPlayers: 2,
  maxPlayers: 20,
  turnsPerLevel: 6,
  /** مهلة إضافية صغيرة تعوض تأخير الشبكة */
  graceMs: 700,
  /** إلغاء الجولة تلقائياً إذا ما بدأت خلال هالمدة */
  lobbyTimeoutMs: 10 * 60_000,
};

export function loadConfig(env: object): void {
  const e = env as Record<string, unknown>;
  const str = (k: string) => (typeof e[k] === "string" ? (e[k] as string).trim() : "");
  const int = (k: string, fallback: number) => {
    const n = Number.parseInt(str(k), 10);
    return Number.isFinite(n) ? n : fallback;
  };
  config.botToken = str("BOT_TOKEN");
  config.apiRoot = str("TELEGRAM_API_ROOT") || "https://api.telegram.org";
  config.aiKey = str("ANTHROPIC_API_KEY");
  config.aiEnabled = Boolean(config.aiKey);
  config.aiModel = str("AI_MODEL") || "claude-haiku-4-5";
  config.aiFailOpen = str("AI_FAIL_OPEN").toLowerCase() !== "false";
  config.aiTimeoutMs = int("AI_TIMEOUT_MS", 6000);
  config.adminIds = new Set(
    str("BOT_ADMIN_IDS")
      .split(",")
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter(Number.isFinite),
  );
  config.brandName = str("BRAND_NAME") || "كروب المشاهير";
  config.minPlayers = Math.max(2, int("MIN_PLAYERS", 2));
  config.maxPlayers = Math.min(30, int("MAX_PLAYERS", 20));
  config.turnsPerLevel = Math.max(1, int("TURNS_PER_LEVEL", 6));
  config.graceMs = int("GRACE_MS", 700);
  config.lobbyTimeoutMs = int("LOBBY_TIMEOUT_MIN", 10) * 60_000;
}

/** مستويات اللعبة: كل TURNS_PER_LEVEL أسئلة ينزل الوقت 4 ثواني */
export const LEVELS = [
  { name: "المستوى السهل", seconds: 12, color: "#2ecc71" },
  { name: "المستوى المتوسط", seconds: 8, color: "#f5a623" },
  { name: "المستوى الصعب", seconds: 4, color: "#e8493f" },
] as const;

/** وضع الفرق: نفس المستويات + مستوى أخير أسرع (2.3 ثانية) */
export const TEAM_LEVELS = [...LEVELS, { name: "المستوى الأسطوري", seconds: 2.3, color: "#d946ef" }] as const;

export function levelForTurn(turnNumber: number, team = false) {
  const list = team ? TEAM_LEVELS : LEVELS;
  const idx = Math.min(list.length - 1, Math.floor(turnNumber / config.turnsPerLevel));
  return list[idx];
}
