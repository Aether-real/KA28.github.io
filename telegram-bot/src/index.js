import puppeteer from '@cloudflare/puppeteer';

const API_BASE = 'https://api.telegram.org';
const LAST_ISSUE_KEY = 'telegram:last-pushed-issue';
const PRIVATE_PREFIX = 'telegram:private:';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}
function required(env, key) {
  const value = env[key];
  if (!value) throw new Error(`Missing Worker setting: ${key}`);
  return value;
}
async function telegram(env, method, payload) {
  const token = required(env, 'TELEGRAM_BOT_TOKEN');
  const response = await fetch(`${API_BASE}/bot${token}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(`Telegram ${method} failed: ${result.description || response.status}`);
  return result.result;
}
async function sendPhoto(env, chatId, png, caption) {
  const token = required(env, 'TELEGRAM_BOT_TOKEN');
  const form = new FormData();
  form.set('chat_id', String(chatId));
  form.set('caption', caption);
  form.set('photo', new Blob([png], { type: 'image/png' }), 'KA28-开奖走势图.png');
  const response = await fetch(`${API_BASE}/bot${token}/sendPhoto`, { method: 'POST', body: form });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(`Telegram sendPhoto failed: ${result.description || response.status}`);
  return result.result;
}
async function renderOfficialTrend(env) {
  const browser = await puppeteer.launch(env.BROWSER);
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1600, height: 1200, deviceScaleFactor: 2 });
    page.setDefaultNavigationTimeout(60000);
    const url = new URL(env.SITE_URL || 'https://aether-real.github.io/KA28.github.io/');
    url.searchParams.set('preview', '1');
    url.searchParams.set('telegram-render', '1');
    await page.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('#ka28TelegramTrendCanvas', { timeout: 60000 });
    const state = await page.evaluate(() => window.__KA28_TELEGRAM_STATE || null);
    if (!state?.latestId || !state.online) throw new Error('网站未能取得在线最新开奖，已阻止发送旧快照');
    const png = await page.$eval('#ka28TelegramTrendCanvas', el => el.toDataURL('image/png'));
    const base64 = png.split(',')[1];
    if (!base64) throw new Error('官网走势图 PNG 生成失败');
    const binary = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    return { png: binary, state };
  } finally {
    await browser.close();
  }
}
async function recipients(env) {
  const ids = [];
  if (env.GROUP_CHAT_ID) ids.push({ type: '群组', id: env.GROUP_CHAT_ID });
  if (env.CHANNEL_CHAT_ID) ids.push({ type: '频道', id: env.CHANNEL_CHAT_ID });
  const listed = await env.BOT_KV.list({ prefix: PRIVATE_PREFIX });
  for (const key of listed.keys) ids.push({ type: '私聊', id: key.name.slice(PRIVATE_PREFIX.length) });
  return ids;
}
async function broadcast(env, png, state) {
  const targets = await recipients(env);
  if (!targets.length) throw new Error('尚未配置群组/频道，也没有用户通过 /start 订阅私聊');
  const caption = `KA28 开奖走势图\n最新期号：${state.latestId}\n统计期数：${state.count}\n数据：官网实时同步`;
  const failures = [];
  let delivered = 0;
  for (const target of targets) {
    const deliveryKey = `telegram:delivered:${state.latestId}:${target.id}`;
    if (await env.BOT_KV.get(deliveryKey)) { delivered++; continue; }
    try {
      await sendPhoto(env, target.id, png, caption);
      await env.BOT_KV.put(deliveryKey, new Date().toISOString(), { expirationTtl: 60 * 60 * 24 * 90 });
      delivered++;
    } catch (error) { failures.push(`${target.type} ${target.id}: ${error.message}`); }
  }
  if (failures.length) throw new Error(failures.join('；'));
  return delivered;
}
async function runScheduled(env) {
  const rendered = await renderOfficialTrend(env);
  const previous = await env.BOT_KV.get(LAST_ISSUE_KEY);
  if (String(previous || '') === String(rendered.state.latestId)) {
    return { sent: false, issue: rendered.state.latestId, reason: 'duplicate' };
  }
  const count = await broadcast(env, rendered.png, rendered.state);
  // 只有所有目标均成功才提交期号；部分失败会在下一轮重新推送。
  await env.BOT_KV.put(LAST_ISSUE_KEY, String(rendered.state.latestId));
  await env.BOT_KV.put('telegram:last-success', JSON.stringify({ issue: rendered.state.latestId, count, at: new Date().toISOString() }));
  return { sent: true, issue: rendered.state.latestId, recipients: count };
}
async function handleWebhook(request, env) {
  const secret = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
  if (!secret || secret !== required(env, 'TELEGRAM_WEBHOOK_SECRET')) return json({ ok: false }, 403);
  const update = await request.json();
  const message = update.message || update.channel_post;
  if (!message?.chat?.id || !message.text) return json({ ok: true });
  const chatId = String(message.chat.id);
  const text = message.text.trim();
  const command = text.split(/\s+/)[0].split('@')[0].toLowerCase();
  if (command === '/start' || command === '/subscribe') {
    if (message.chat.type === 'private') {
      await env.BOT_KV.put(`${PRIVATE_PREFIX}${chatId}`, JSON.stringify({ firstSeen: new Date().toISOString(), username: message.from?.username || '' }));
    }
    await telegram(env, 'sendMessage', { chat_id: chatId, text: 'KA28 机器人已连接。每期开奖后将自动推送官网完整走势图。\n/trend - 立即获取最新走势图\n/unsubscribe - 取消私聊订阅' });
  } else if (command === '/unsubscribe' && message.chat.type === 'private') {
    await env.BOT_KV.delete(`${PRIVATE_PREFIX}${chatId}`);
    await telegram(env, 'sendMessage', { chat_id: chatId, text: '已取消私聊自动推送。需要恢复时发送 /start。' });
  } else if (command === '/trend') {
    try {
      const rendered = await renderOfficialTrend(env);
      await sendPhoto(env, chatId, rendered.png, `KA28 官网完整走势图\n最新期号：${rendered.state.latestId}`);
    } catch (error) {
      await telegram(env, 'sendMessage', { chat_id: chatId, text: `走势图生成失败：${error.message}` });
    }
  } else if (command === '/status') {
    const last = await env.BOT_KV.get('telegram:last-success');
    await telegram(env, 'sendMessage', { chat_id: chatId, text: `KA28 推送状态\n最近成功：${last || '暂无记录'}` });
  }
  return json({ ok: true });
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/telegram/webhook' && request.method === 'POST') return handleWebhook(request, env);
    if (url.pathname === '/health') return json({ ok: true, service: 'KA28 Telegram Bot' });
    if (url.pathname === '/admin/run' && request.method === 'POST') {
      const auth = request.headers.get('Authorization');
      if (auth !== `Bearer ${required(env, 'ADMIN_SECRET')}`) return json({ ok: false }, 403);
      try { return json(await runScheduled(env)); }
      catch (error) { return json({ ok: false, error: error.message }, 502); }
    }
    return json({ ok: false, error: 'Not found' }, 404);
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runScheduled(env).catch(async error => {
      await env.BOT_KV.put('telegram:last-error', JSON.stringify({ error: error.message, at: new Date().toISOString() }));
    }));
  }
};
