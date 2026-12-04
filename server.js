// Бот @nfcmetki_bot: заказы с сайта (POST /order) -> Telegram, плюс управление админами.
// Без зависимостей — нужен только Node 18+.
// Переменные окружения (задаются в Render, НЕ в коде):
//   BOT_TOKEN       — токен от @BotFather
//   CHAT_ID         — id чата, куда слать заказы (узнать: напишите боту /start)
//   ALLOWED_ORIGIN  — адрес сайта (несколько — через запятую)
//   OWNER_ID        — (необязательно) id владельца, который управляет админами. По умолчанию = CHAT_ID
//   UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN — (рекомендуется) чтобы список админов
//                     не терялся при перезапуске бесплатного Render. Без них данные хранятся в файле.
const http = require("http");
const fs = require("fs");
const crypto = require("crypto");
require("dns").setDefaultResultOrder("ipv4first"); // обходим обрывы по IPv6

const { BOT_TOKEN, CHAT_ID, ALLOWED_ORIGIN, RENDER_EXTERNAL_URL } = process.env;
const RU = process.env.UPSTASH_REDIS_REST_URL, RT = process.env.UPSTASH_REDIS_REST_TOKEN;
const DATA_FILE = process.env.DATA_FILE || "data.json";
const PORT = process.env.PORT || 3000;
if (!BOT_TOKEN) { console.error("BOT_TOKEN не задан"); process.exit(1); }

const OWNER = Number(process.env.OWNER_ID || CHAT_ID || 0);
const API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const SECRET = crypto.createHash("sha256").update(BOT_TOKEN).digest("hex").slice(0, 32);
const origins = (ALLOWED_ORIGIN || "").split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);

// ---------- Telegram ----------
// запрос с тремя попытками (разовые обрывы соединения не страшны)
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
const say = (chat_id, text, extra = {}) => tg("sendMessage", { chat_id, text, parse_mode: "HTML", ...extra });

const esc = (t) =>
  String(t ?? "").slice(0, 300).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

// ---------- Хранилище: users (кто писал боту) и admins (id) ----------
let db = { users: {}, admins: [], orders: {} };
const redis = async (cmd) => {
  const r = await fetch(RU, {
    method: "POST",
    headers: { Authorization: `Bearer ${RT}` },
    body: JSON.stringify(cmd),
    signal: AbortSignal.timeout(8000),
  });
  return (await r.json()).result;
};
async function loadDb() {
  try {
    let raw;
    if (RU && RT) raw = await redis(["GET", "nfc_db"]);
    else if (fs.existsSync(DATA_FILE)) raw = fs.readFileSync(DATA_FILE, "utf8");
    if (raw) { const d = JSON.parse(raw); db = { users: d.users || {}, admins: d.admins || [], orders: d.orders || {} }; }
  } catch (e) { console.error("loadDb:", e); }
}
async function saveDb() {
  try {
    const raw = JSON.stringify(db);
    if (RU && RT) await redis(["SET", "nfc_db", raw]);
    else fs.writeFileSync(DATA_FILE, raw);
  } catch (e) { console.error("saveDb:", e); }
}
const label = (id) => {
  const u = db.users[id] || {};
  return u.username ? "@" + esc(u.username) : esc(u.name || id);
};

// ---------- Меню владельца ----------
const ORDERS_ROW = [
  { text: "🆕 Новые заказы", callback_data: "ord:new" },
  { text: "✅ Выполненные заказы", callback_data: "ord:done" },
];
const ADMIN_MENU = { inline_keyboard: [ORDERS_ROW] };
const MENU = {
  inline_keyboard: [
    ORDERS_ROW,
    [{ text: "👤 Назначить админа", callback_data: "adm:add" }],
    [{ text: "📋 Список админов", callback_data: "adm:list" }, { text: "🗑 Убрать админа", callback_data: "adm:del" }],
  ],
};
const showMenu = (chat) => say(chat, "Меню управления. Заказы приходят вам и всем админам.", { reply_markup: MENU });
const pending = new Map(); // owner -> "add" (ждём @username)
const isStaff = (id) => id === OWNER || db.admins.includes(id);
const menuFor = (id) => (id === OWNER ? MENU : ADMIN_MENU);

// ---------- Заказы: new -> done ----------
const doneBtn = (oid) => ({ inline_keyboard: [[{ text: "✅ Выполнено", callback_data: "ord:ok:" + oid }]] });
const fmtDate = (ts) => new Date(ts).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" });
const doneLine = (o) => `\n\n✅ <b>Выполнен</b> ${fmtDate(o.doneAt)}`;
function pruneOrders() { // храним не больше 300 заказов, удаляем самые старые выполненные
  const ids = Object.keys(db.orders);
  if (ids.length <= 300) return;
  ids.filter((k) => db.orders[k].status === "done")
    .sort((a, b) => db.orders[a].doneAt - db.orders[b].doneAt)
    .slice(0, ids.length - 300)
    .forEach((k) => delete db.orders[k]);
}

async function onOrderCb(q, chat, d, answer) {
  if (d === "ord:new" || d === "ord:done") {
    await answer();
    if (!chat) return;
    const isNew = d === "ord:new";
    const list = Object.entries(db.orders)
      .filter(([, o]) => (o.status === "new") === isNew)
      .sort((a, b) => (isNew ? a[1].ts - b[1].ts : b[1].doneAt - a[1].doneAt))
      .slice(0, 20);
    if (!list.length) return say(chat, isNew ? "Новых заказов нет." : "Выполненных заказов пока нет.", { reply_markup: menuFor(q.from.id) });
    await say(chat, isNew ? `🆕 <b>Новые заказы:</b> ${list.length}` : `✅ <b>Выполненные заказы</b> (последние ${list.length})`);
    for (const [oid, o] of list) {
      if (isNew) await say(chat, o.text, { reply_markup: doneBtn(oid) });
      else await say(chat, o.text + doneLine(o));
    }
    return say(chat, "Меню:", { reply_markup: menuFor(q.from.id) });
  }
  if (d.startsWith("ord:ok:")) {
    const o = db.orders[d.slice(7)];
    if (!o) return answer("Заказ не найден");
    const msg = q.message;
    const edit = () => msg && tg("editMessageText", {
      chat_id: msg.chat.id, message_id: msg.message_id, text: o.text + doneLine(o),
      parse_mode: "HTML", reply_markup: { inline_keyboard: [] },
    }).catch(console.error);
    if (o.status === "done") { await answer("Уже выполнен"); return edit(); }
    o.status = "done";
    o.doneAt = Date.now();
    await saveDb();
    await answer("Перенесён в выполненные ✅");
    return edit();
  }
  return answer();
}

async function onMessage(m) {
  if (!m.from) return;
  const text = typeof m.text === "string" ? m.text.trim() : "";
  // в группах отвечаем только на /start (чтобы узнать id группы)
  if (m.chat.type !== "private") {
    if (text.startsWith("/start")) await say(m.chat.id, `chat_id этого чата: <code>${m.chat.id}</code>`);
    return;
  }
  // запоминаем всех, кто пишет боту — так можно найти человека по @username
  const rec = { username: (m.from.username || "").toLowerCase(), name: [m.from.first_name, m.from.last_name].filter(Boolean).join(" ") };
  const old = db.users[m.from.id];
  if (!old || old.username !== rec.username || old.name !== rec.name) { db.users[m.from.id] = rec; await saveDb(); }

  if (!OWNER) return say(m.chat.id, `Ваш chat_id: <code>${m.chat.id}</code>`);

  if (m.from.id !== OWNER) {
    const isAdm = db.admins.includes(m.from.id);
    if (text.startsWith("/start")) {
      await say(m.chat.id, "Привет! Это бот заказов NFC STUDIO." + (isAdm ? "\n✅ Вы админ — заказы будут приходить сюда." : ""));
    }
    if (isAdm) await say(m.chat.id, "Заказы:", { reply_markup: ADMIN_MENU });
    return;
  }

  // владелец
  if (pending.get(OWNER) === "add" && text && !text.startsWith("/")) {
    pending.delete(OWNER);
    const mt = text.match(/@?([A-Za-z0-9_]{4,32})/);
    const uname = mt ? mt[1].toLowerCase() : "";
    const id = Object.keys(db.users).find((k) => db.users[k].username === uname);
    if (!id) {
      await say(m.chat.id, `Не нашёл @${esc(uname || text)}. Человек должен сначала открыть бота и нажать Start (/start), и у него должен быть username в Telegram.`);
    } else if (Number(id) === OWNER) {
      await say(m.chat.id, "Это вы — владелец, вы и так получаете заказы.");
    } else if (db.admins.includes(Number(id))) {
      await say(m.chat.id, `${label(id)} уже админ.`);
    } else {
      db.admins.push(Number(id));
      await saveDb();
      await say(m.chat.id, `✅ ${label(id)} назначен админом.`);
      say(Number(id), "Вас назначили админом бота NFC STUDIO. Теперь заказы будут приходить сюда.").catch(console.error);
    }
    return showMenu(m.chat.id);
  }
  pending.delete(OWNER);
  return showMenu(m.chat.id);
}

async function onCallback(q) {
  const answer = (t) => tg("answerCallbackQuery", { callback_query_id: q.id, ...(t ? { text: t } : {}) }).catch(console.error);
  if (!isStaff(q.from.id)) return answer("Нет доступа");
  const chat = q.message && q.message.chat.id;
  const d = q.data || "";
  if (d.startsWith("ord:")) return onOrderCb(q, chat, d, answer);
  if (q.from.id !== OWNER) return answer("Только для владельца");
  await answer();
  if (!chat) return;

  if (d === "adm:add") {
    pending.set(OWNER, "add");
    return say(chat, "Отправьте <b>@username</b> человека, которого назначить админом.\n(Он должен сначала написать боту /start.)");
  }
  if (d === "adm:list") {
    const lines = db.admins.map((id, i) => `${i + 1}. ${label(id)}`);
    return say(chat, "<b>Владелец:</b> вы\n<b>Админы:</b>\n" + (lines.length ? lines.join("\n") : "пока нет"), { reply_markup: MENU });
  }
  if (d === "adm:del") {
    if (!db.admins.length) return say(chat, "Админов пока нет.", { reply_markup: MENU });
    return say(chat, "Кого убрать?", {
      reply_markup: { inline_keyboard: db.admins.map((id) => [{ text: "❌ " + (db.users[id] && db.users[id].username ? "@" + db.users[id].username : (db.users[id] && db.users[id].name) || id), callback_data: "adm:rm:" + id }]) },
    });
  }
  if (d.startsWith("adm:rm:")) {
    const id = Number(d.slice(7));
    if (!db.admins.includes(id)) return say(chat, "Этого админа уже нет в списке.", { reply_markup: MENU });
    const name = label(id);
    db.admins = db.admins.filter((x) => x !== id);
    await saveDb();
    say(id, "Вас больше нет в списке админов бота.").catch(console.error);
    return say(chat, `🗑 ${name} больше не админ.`, { reply_markup: MENU });
  }
}

// ---------- HTTP ----------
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

const last = new Map(); // 1 заказ в 5 секунд с IP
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
    `${o.demo ? "🧪 <b>ДЕМО</b>\n" : ""}🛒 <b>Новый заказ ${esc(o.num)}</b>\n${esc(o.dt)}\n\n` +
    `${items}\n\n` +
    `💰 Итого: <b>${esc(o.total)} ₽</b> (доставка ${esc(o.dl)} ₽)\n` +
    `🚚 ${o.service === "wb" ? "Wildberries" : "Авито Доставка"}, ${esc(o.city)}\n` +
    `📍 ${esc(o.addr)}\n\n` +
    `👤 ${esc(o.name)}\n📞 ${esc(o.phone)}`;

  // получатели: основной чат + все админы
  // заказ сохраняем как «новый» — он останется в списке, даже если отправка не удалась
  const oid = now.toString(36) + crypto.randomBytes(2).toString("hex");
  db.orders[oid] = { text, status: "new", ts: now };
  pruneOrders();
  await saveDb();
  const to = [...new Set([String(CHAT_ID), ...db.admins.map(String)])];
  const results = await Promise.allSettled(to.map((id) => say(id, text, { reply_markup: doneBtn(oid) })));
  const ok = results.filter((r) => r.status === "fulfilled" && r.value.ok).length;
  if (!ok) { console.error("Ни одно сообщение не доставлено", results); return send(res, 502, "tg error", cors); }
  send(res, 200, "sent", cors);
}

async function handleTg(req, res) {
  if (req.method !== "POST" || req.headers["x-telegram-bot-api-secret-token"] !== SECRET) return send(res, 403, "");
  send(res, 200, "");
  try {
    const u = await readJson(req);
    if (u.message) await onMessage(u.message);
    else if (u.callback_query) await onCallback(u.callback_query);
  } catch (e) { console.error(e); }
}

loadDb().then(() => {
  http
    .createServer((req, res) => {
      const path = (req.url || "").split("?")[0];
      if (path === "/order") return handleOrder(req, res);
      if (path === "/tg") return handleTg(req, res);
      send(res, 200, "ok"); // healthcheck
    })
    .listen(PORT, async () => {
      console.log("listening on", PORT, "| storage:", RU && RT ? "upstash" : "file");
      if (RENDER_EXTERNAL_URL) {
        try {
          const me = await tg("getMe", {});
          console.log("getMe:", me.status);
          const r = await tg("setWebhook", { url: `${RENDER_EXTERNAL_URL}/tg`, secret_token: SECRET });
          console.log("setWebhook:", await r.text());
        } catch (e) { console.error("setWebhook failed", e); }
      }
    });
});
