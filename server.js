// Бот @nfcmetki_bot: принимает заказы с сайта (POST /order) и шлёт их в Telegram.
// Без зависимостей — нужен только Node 18+.
// Переменные окружения (задаются в Render, НЕ в коде):
//   BOT_TOKEN       — токен от @BotFather
//   CHAT_ID         — id чата, куда слать заказы (узнать: напишите боту /start)
//   ALLOWED_ORIGIN  — адрес сайта, можно несколько через запятую:
//                     https://example.ru,https://www.example.ru
const http = require("http");
const crypto = require("crypto");
require("dns").setDefaultResultOrder("ipv4first"); // обходим обрывы по IPv6

const { BOT_TOKEN, CHAT_ID, ALLOWED_ORIGIN, RENDER_EXTERNAL_URL } = process.env;
const PORT = process.env.PORT || 3000;
if (!BOT_TOKEN) { console.error("BOT_TOKEN не задан"); process.exit(1); }

const API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const SECRET = crypto.createHash("sha256").update(BOT_TOKEN).digest("hex").slice(0, 32);
const origins = (ALLOWED_ORIGIN || "").split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);

// запрос к Telegram с тремя попытками (разовые обрывы соединения не страшны)
const tg = async (method, body) => {
  let err;
  for (let i = 1; i <= 3; i++) {
    try {
      return await fetch(`${API}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });
    } catch (e) {
      err = e;
      console.error(`Telegram ${method}: попытка ${i} не удалась:`, e.cause ? e.cause.code : e.message);
      await new Promise((r) => setTimeout(r, 1000 * i));
    }
  }
  throw err;
};

const esc = (t) =>
  String(t ?? "").slice(0, 300).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

const send = (res, code, body = "", headers = {}) => {
  res.writeHead(code, { "Content-Type": "text/plain; charset=utf-8", ...headers });
  res.end(body);
};

const readJson = (req) =>
  new Promise((resolve, reject) => {
    let size = 0, data = "";
    req.on("data", (c) => {
      size += c.length;
      if (size > 20000) { reject(new Error("too big")); req.destroy(); return; }
      data += c;
    });
    req.on("end", () => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } });
    req.on("error", reject);
  });

// 1 заказ в 5 секунд с IP
const last = new Map();
const ipOf = (req) => (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();

async function handleOrder(req, res) {
  const origin = req.headers.origin || "";
  if (origins.length && !origins.includes(origin)) return send(res, 403, "forbidden");
  const cors = {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
  if (req.method === "OPTIONS") return send(res, 204, "", cors);
  if (req.method !== "POST") return send(res, 405, "method", cors);
  if (!CHAT_ID) return send(res, 500, "CHAT_ID не задан", cors);

  let o;
  try { o = await readJson(req); } catch { return send(res, 400, "bad json", cors); }
  if (!o || typeof o !== "object") return send(res, 400, "bad json", cors);

  const ip = ipOf(req), now = Date.now();
  if (now - (last.get(ip) || 0) < 5000) return send(res, 429, "slow", cors);
  last.set(ip, now);
  if (last.size > 5000) last.clear();

  const items = (Array.isArray(o.items) ? o.items : []).slice(0, 30).map(esc).join("\n");
  const text =
    `🛒 <b>Новый заказ ${esc(o.num)}</b>\n${esc(o.dt)}\n\n` +
    `${items}\n\n` +
    `💰 Итого: <b>${esc(o.total)} ₽</b> (доставка ${esc(o.dl)} ₽)\n` +
    `🚚 ${o.service === "wb" ? "Wildberries" : "Авито Доставка"}, ${esc(o.city)}\n` +
    `📍 ${esc(o.addr)}\n\n` +
    `👤 ${esc(o.name)}\n📞 ${esc(o.phone)}`;

  try {
    const r = await tg("sendMessage", { chat_id: CHAT_ID, text, parse_mode: "HTML" });
    if (!r.ok) { console.error("Telegram:", r.status, await r.text()); return send(res, 502, "tg error", cors); }
    send(res, 200, "sent", cors);
  } catch (e) {
    console.error(e);
    send(res, 502, "tg error", cors);
  }
}

// Вебхук Telegram: на /start бот присылает chat_id
async function handleTg(req, res) {
  if (req.method !== "POST" || req.headers["x-telegram-bot-api-secret-token"] !== SECRET) return send(res, 403, "");
  send(res, 200, "");
  try {
    const m = (await readJson(req)).message;
    if (m && typeof m.text === "string" && m.text.startsWith("/start"))
      await tg("sendMessage", { chat_id: m.chat.id, text: `Ваш chat_id: ${m.chat.id}` });
  } catch (e) { console.error(e); }
}

http
  .createServer((req, res) => {
    const path = (req.url || "").split("?")[0];
    if (path === "/order") return handleOrder(req, res);
    if (path === "/tg") return handleTg(req, res);
    send(res, 200, "ok"); // healthcheck
  })
  .listen(PORT, async () => {
    console.log("listening on", PORT);
    if (RENDER_EXTERNAL_URL) {
      try {
        const me = await tg("getMe", {});
        console.log("getMe:", me.status);
        const r = await tg("setWebhook", { url: `${RENDER_EXTERNAL_URL}/tg`, secret_token: SECRET });
        console.log("setWebhook:", await r.text());
      } catch (e) { console.error("setWebhook failed", e); }
    }
  });
