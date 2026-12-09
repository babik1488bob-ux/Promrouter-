const express = require("express");
const { Telegraf, Markup } = require("telegraf");
const { Pool } = require("pg");
const path = require("path");

const required = ["BOT_TOKEN", "ADMIN_IDS", "DATABASE_URL", "WEBAPP_URL"];
for (const k of required) if (!process.env[k]) {
  console.error(`Missing environment variable: ${k}`); process.exit(1);
}
const ADMIN_IDS = new Set(process.env.ADMIN_IDS.split(",").map(x => x.trim()).filter(Boolean));
const FREE_DAILY = 10;
const STARS_PER_PACK = Math.max(1, Number(process.env.STARS_PER_PACK || 10));
const SENDS_PER_PACK = Math.max(1, Number(process.env.SENDS_PER_PACK || 10));
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false }
});
const bot = new Telegraf(process.env.BOT_TOKEN);
const app = express();
app.use(express.json({ limit: "256kb" }));
app.use(express.static(path.join(__dirname, "public")));

const isAdmin = id => ADMIN_IDS.has(String(id));
const dayKey = () => new Date().toISOString().slice(0, 10);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
async function db(q, p=[]) { return (await pool.query(q,p)).rows; }
async function initDb() {
  await db(`CREATE TABLE IF NOT EXISTS users(
    telegram_id BIGINT PRIMARY KEY, username TEXT, created_at TIMESTAMPTZ DEFAULT now(),
    extra_credits INTEGER NOT NULL DEFAULT 0, daily_used INTEGER NOT NULL DEFAULT 0,
    usage_day DATE NOT NULL DEFAULT CURRENT_DATE
  )`);
  await db(`CREATE TABLE IF NOT EXISTS chats(
    id BIGSERIAL PRIMARY KEY, chat_id BIGINT UNIQUE NOT NULL, title TEXT NOT NULL,
    chat_type TEXT, added_at TIMESTAMPTZ DEFAULT now()
  )`);
  await db(`CREATE TABLE IF NOT EXISTS campaigns(
    id BIGSERIAL PRIMARY KEY, owner_id BIGINT NOT NULL, message TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'sent', total INTEGER DEFAULT 0, succeeded INTEGER DEFAULT 0,
    failed INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT now()
  )`);
  await db(`CREATE TABLE IF NOT EXISTS payments(
    id BIGSERIAL PRIMARY KEY, telegram_id BIGINT NOT NULL, charge_id TEXT UNIQUE NOT NULL,
    stars INTEGER NOT NULL, credits INTEGER NOT NULL, created_at TIMESTAMPTZ DEFAULT now()
  )`);
}
async function ensureUser(id, username) {
  await db(`INSERT INTO users(telegram_id,username) VALUES($1,$2)
    ON CONFLICT(telegram_id) DO UPDATE SET username=EXCLUDED.username`, [id, username || null]);
}
async function userRow(id) {
  const rows = await db(`SELECT *, CASE WHEN usage_day=CURRENT_DATE THEN daily_used ELSE 0 END AS used_today
    FROM users WHERE telegram_id=$1`, [id]);
  return rows[0];
}
async function allowance(id) {
  const u = await userRow(id);
  return Math.max(0, FREE_DAILY - Number(u.used_today)) + Number(u.extra_credits);
}
async function consumeOne(id) {
  return await db(`UPDATE users SET
    extra_credits = CASE WHEN extra_credits>0 THEN extra_credits-1 ELSE extra_credits END,
    daily_used = CASE WHEN extra_credits>0 THEN daily_used ELSE
      CASE WHEN usage_day=CURRENT_DATE THEN daily_used+1 ELSE 1 END END,
    usage_day=CURRENT_DATE
    WHERE telegram_id=$1
    RETURNING *`, [id]);
}
function menu() {
  return Markup.inlineKeyboard([
    [Markup.button.webApp("🖥 Открыть панель", process.env.WEBAPP_URL)],
    [Markup.button.callback("📊 Статистика", "stats"), Markup.button.callback("🚀 Рассылка", "send")],
    [Markup.button.callback("👥 Чаты", "chats"), Markup.button.callback("⭐ Пополнить", "buy")],
    [Markup.button.callback("📜 История", "history"), Markup.button.callback("❓ Помощь", "help")]
  ]);
}
async function showMenu(ctx) {
  await ensureUser(ctx.from.id, ctx.from.username);
  if (!isAdmin(ctx.from.id)) return ctx.reply("⛔ Доступ закрыт. Этот сервис приватный.");
  return ctx.reply("🔷 <b>AutoSender PRO</b>\nВыбери действие:", { parse_mode: "HTML", ...menu() });
}
bot.start(showMenu);
bot.command("panel", showMenu);
bot.command("help", async ctx => {
  if (!isAdmin(ctx.from.id)) return ctx.reply("⛔ Нет доступа.");
  await ctx.reply("Команды:\n/stats — статистика\n/chats — выбранные чаты\n/addchat — добавить этот групповой чат\n/removechat ID — удалить чат\n/send — создать рассылку\n/buy — купить дополнительные отправки\n/grant ID КОЛИЧЕСТВО — выдать отправки (админ)");
});
bot.command("stats", async ctx => {
  if (!isAdmin(ctx.from.id)) return ctx.reply("⛔ Нет доступа.");
  await ensureUser(ctx.from.id, ctx.from.username);
  const u = await userRow(ctx.from.id);
  const cs = await db("SELECT count(*)::int n FROM chats");
  const camp = await db("SELECT count(*)::int n, COALESCE(sum(succeeded),0)::int sent, COALESCE(sum(failed),0)::int failed FROM campaigns WHERE owner_id=$1", [ctx.from.id]);
  await ctx.reply(`📊 Статистика\nБесплатно использовано сегодня: ${u.used_today}/${FREE_DAILY}\nДополнительные отправки: ${u.extra_credits}\nДоступно сейчас: ${await allowance(ctx.from.id)}\nЧатов: ${cs[0].n}\nРассылок: ${camp[0].n}\nУспешно: ${camp[0].sent} · Ошибок: ${camp[0].failed}`);
});
bot.command("chats", async ctx => {
  if (!isAdmin(ctx.from.id)) return ctx.reply("⛔ Нет доступа.");
  const rows = await db("SELECT chat_id,title FROM chats ORDER BY title");
  await ctx.reply(rows.length ? "👥 Подключённые чаты:\n" + rows.map(x => `• ${esc(x.title)} (${x.chat_id})`).join("\n") : "Пока нет чатов. Добавь бота в группу и отправь там /addchat.", {parse_mode:"HTML"});
});
bot.command("addchat", async ctx => {
  if (!isAdmin(ctx.from.id)) return ctx.reply("⛔ Нет доступа.");
  if (!["group","supergroup"].includes(ctx.chat.type)) return ctx.reply("Эту команду нужно отправить в нужной группе.");
  const title = ctx.chat.title || String(ctx.chat.id);
  await db(`INSERT INTO chats(chat_id,title,chat_type) VALUES($1,$2,$3)
    ON CONFLICT(chat_id) DO UPDATE SET title=EXCLUDED.title`, [ctx.chat.id,title,ctx.chat.type]);
  await ctx.reply(`✅ Чат «${esc(title)}» добавлен.`, {parse_mode:"HTML"});
});
bot.command("removechat", async ctx => {
  if (!isAdmin(ctx.from.id)) return ctx.reply("⛔ Нет доступа.");
  const id = ctx.message.text.split(/\s+/)[1];
  if (!id) return ctx.reply("Формат: /removechat CHAT_ID");
  await db("DELETE FROM chats WHERE chat_id=$1", [id]);
  await ctx.reply("Готово.");
});
bot.command("grant", async ctx => {
  if (!isAdmin(ctx.from.id)) return ctx.reply("⛔ Нет доступа.");
  const [, uid, amount] = ctx.message.text.trim().split(/\s+/);
  const n = Number(amount);
  if (!uid || !Number.isInteger(n) || n < 1 || n > 10000) return ctx.reply("Формат: /grant TELEGRAM_ID КОЛИЧЕСТВО");
  await db(`INSERT INTO users(telegram_id,extra_credits) VALUES($1,$2)
    ON CONFLICT(telegram_id) DO UPDATE SET extra_credits=users.extra_credits+EXCLUDED.extra_credits`, [uid,n]);
  await ctx.reply(`✅ Выдано ${n} дополнительных отправок пользователю ${uid}.`);
});
bot.command("buy", async ctx => {
  if (!isAdmin(ctx.from.id)) return ctx.reply("⛔ Нет доступа.");
  await sendStarsInvoice(ctx);
});
async function sendStarsInvoice(ctx) {
  await ctx.replyWithInvoice({
    title: `Пакет ${SENDS_PER_PACK} отправок`,
    description: `Дополнительные ${SENDS_PER_PACK} запуска рассылки.`,
    payload: `autosender_pack_${ctx.from.id}_${Date.now()}`,
    currency: "XTR",
    prices: [{ label: `${SENDS_PER_PACK} отправок`, amount: STARS_PER_PACK }]
  });
}
bot.on("pre_checkout_query", async ctx => ctx.answerPreCheckoutQuery(true));
bot.on("successful_payment", async ctx => {
  if (!isAdmin(ctx.from.id)) return;
  const p = ctx.message.successful_payment;
  const rows = await db("SELECT telegram_id FROM payments WHERE charge_id=$1", [p.telegram_payment_charge_id]);
  if (rows.length) return ctx.reply("Этот платёж уже обработан.");
  await db("INSERT INTO payments(telegram_id,charge_id,stars,credits) VALUES($1,$2,$3,$4)",
    [ctx.from.id,p.telegram_payment_charge_id,p.total_amount,SENDS_PER_PACK]);
  await db("UPDATE users SET extra_credits=extra_credits+$1 WHERE telegram_id=$2", [SENDS_PER_PACK,ctx.from.id]);
  await ctx.reply(`⭐ Оплата прошла! Добавлено ${SENDS_PER_PACK} отправок.`);
});
bot.action("stats", async ctx => { await ctx.answerCbQuery(); await ctx.reply("Используй /stats для подробной статистики."); });
bot.action("chats", async ctx => { await ctx.answerCbQuery(); await ctx.telegram.sendMessage(ctx.from.id,"Список чатов: /chats"); });
bot.action("buy", async ctx => { await ctx.answerCbQuery(); if (isAdmin(ctx.from.id)) await sendStarsInvoice(ctx); });
bot.action("help", async ctx => { await ctx.answerCbQuery(); await ctx.telegram.sendMessage(ctx.from.id,"/addchat в группе добавляет её. /send запускает рассылку. /grant ID КОЛИЧЕСТВО выдаёт лимит."); });
bot.action("history", async ctx => {
  await ctx.answerCbQuery();
  if (!isAdmin(ctx.from.id)) return;
  const rows = await db("SELECT id,total,succeeded,failed,created_at FROM campaigns WHERE owner_id=$1 ORDER BY id DESC LIMIT 10",[ctx.from.id]);
  await ctx.telegram.sendMessage(ctx.from.id, rows.length ? rows.map(x=>`#${x.id}: ${x.succeeded}/${x.total} успешно, ошибок ${x.failed} · ${new Date(x.created_at).toLocaleString("ru-RU")}`).join("\n") : "История пока пуста.");
});
bot.action("send", async ctx => { await ctx.answerCbQuery(); if (isAdmin(ctx.from.id)) await ctx.telegram.sendMessage(ctx.from.id,"Отправь команду /send ТЕКСТ — сообщение уйдёт во все добавленные чаты. Перед отправкой проверь, что участники согласны получать такие сообщения."); });
bot.command("send", async ctx => {
  if (!isAdmin(ctx.from.id)) return ctx.reply("⛔ Нет доступа.");
  await ensureUser(ctx.from.id, ctx.from.username);
  const message = ctx.message.text.replace(/^\/send(?:@\w+)?\s*/, "").trim();
  if (!message) return ctx.reply("Формат: /send Текст сообщения");
  const available = await allowance(ctx.from.id);
  if (available < 1) return ctx.reply("Лимит на сегодня исчерпан. Используй /buy для дополнительных отправок.");
  const chats = await db("SELECT chat_id,title FROM chats ORDER BY id");
  if (!chats.length) return ctx.reply("Сначала добавь бота в группы и отправь там /addchat.");
  const inserted = await db("INSERT INTO campaigns(owner_id,message,status,total) VALUES($1,$2,'sending',$3) RETURNING id",[ctx.from.id,message,chats.length]);
  let succeeded=0, failed=0;
  await ctx.reply(`🚀 Начинаю отправку в ${chats.length} выбранных чатов…`);
  for (const chat of chats) {
    try { await bot.telegram.sendMessage(chat.chat_id,message,{disable_web_page_preview:true}); succeeded++; }
    catch(e) { failed++; console.error("Send failed",chat.chat_id,e.message); }
    await new Promise(r=>setTimeout(r,1200));
  }
  await consumeOne(ctx.from.id);
  await db("UPDATE campaigns SET status='sent',succeeded=$1,failed=$2 WHERE id=$3",[succeeded,failed,inserted[0].id]);
  await ctx.reply(`✅ Готово.\nУспешно: ${succeeded}\nОшибок: ${failed}\nОсталось запусков: ${await allowance(ctx.from.id)}`);
});

app.get("/health", (_req,res)=>res.json({ok:true}));
function auth(req,res,next) {
  const id = String(req.header("x-telegram-user-id") || "");
  if (!id || !isAdmin(id)) return res.status(403).json({error:"Доступ закрыт"});
  req.userId=id; next();
}
// The Mini App is served only as a control surface. Telegram initData is verified below.
function verifyInitData(initData) {
  if (!initData) return null;
  const crypto = require("crypto");
  const params = new URLSearchParams(initData);
  const hash = params.get("hash"); params.delete("hash");
  if (!hash) return null;
  const dataCheck = [...params.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${k}=${v}`).join("\n");
  const secret = crypto.createHmac("sha256","WebAppData").update(process.env.BOT_TOKEN).digest();
  const expected = crypto.createHmac("sha256",secret).update(dataCheck).digest("hex");
  if (!crypto.timingSafeEqual(Buffer.from(hash,"hex"),Buffer.from(expected,"hex"))) return null;
  try { return JSON.parse(params.get("user") || "null"); } catch { return null; }
}
app.use("/api", (req,res,next)=>{
  const user=verifyInitData(req.header("x-telegram-init-data"));
  if (!user || !isAdmin(user.id)) return res.status(403).json({error:"Открой Mini App из приватного Telegram-бота."});
  req.userId=String(user.id); next();
});
app.get("/api/dashboard", async (req,res)=>{
  await ensureUser(req.userId,null);
  const u=await userRow(req.userId);
  const chats=await db("SELECT id,chat_id,title FROM chats ORDER BY title");
  const history=await db("SELECT id,total,succeeded,failed,created_at FROM campaigns WHERE owner_id=$1 ORDER BY id DESC LIMIT 8",[req.userId]);
  res.json({freeRemaining:Math.max(0,FREE_DAILY-Number(u.used_today)),extra:Number(u.extra_credits),available:await allowance(req.userId),chats,history});
});
app.post("/api/send", async (req,res)=>{
  const message=String(req.body.message||"").trim();
  if (!message || message.length>4000) return res.status(400).json({error:"Сообщение должно содержать от 1 до 4000 символов."});
  const available=await allowance(req.userId);
  if (available<1) return res.status(402).json({error:"Лимит исчерпан. Купи дополнительные отправки в боте через /buy."});
  const allChats=await db("SELECT chat_id,title FROM chats ORDER BY title");
  const requested=Array.isArray(req.body.chatIds) ? req.body.chatIds.map(String) : allChats.map(c=>String(c.chat_id));
  const chats=allChats.filter(c=>requested.includes(String(c.chat_id)));
  if (!chats.length) return res.status(400).json({error:"Выбери хотя бы один чат. Если список пуст, добавь бота в группу командой /addchat."});
  const ins=await db("INSERT INTO campaigns(owner_id,message,status,total) VALUES($1,$2,'sending',$3) RETURNING id",[req.userId,message,chats.length]);
  let ok=0,bad=0;
  for (const c of chats) {
    try { await bot.telegram.sendMessage(c.chat_id,message,{disable_web_page_preview:true}); ok++; }
    catch(e) { bad++; console.error("Mini App send error",e.message); }
    await new Promise(r=>setTimeout(r,1200));
  }
  await consumeOne(req.userId);
  await db("UPDATE campaigns SET status='sent',succeeded=$1,failed=$2 WHERE id=$3",[ok,bad,ins[0].id]);
  res.json({ok:true,succeeded:ok,failed:bad,available:await allowance(req.userId)});
});
app.get("*",(req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));

(async()=>{
  await initDb();
  app.listen(process.env.PORT||10000,()=>console.log("Web server ready"));
  await bot.launch();
  console.log("Telegram bot started");
})();
process.once("SIGINT",()=>bot.stop("SIGINT"));
process.once("SIGTERM",()=>bot.stop("SIGTERM"));
