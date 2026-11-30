// Every message the bot posts in a group goes into one forum topic,
// "Game Arcade" by default (TOPIC_NAME in wrangler.toml; set it to "" to turn this off).
//
// One small Durable Object per group (TopicRoom) remembers the topic's id.
// The first time the bot posts in a group with Topics switched on, it creates
// the topic. If someone deletes the topic, the next post creates it again.
// Groups without Topics, private chats, or a bot that is not allowed to
// manage topics: messages go to the chat as before.

export const DEFAULT_TOPIC = 'Game Arcade';
const RETRY_NO_FORUM_MS = 5 * 60e3; // check again later if Topics are switched on
const ICON_COLOR = 0x6FB9F0;        // one of the six colours Telegram allows

// Methods that post a new message (and so take message_thread_id).
export const POSTING = new Set(['sendMessage', 'sendGame', 'sendAnimation', 'sendPhoto', 'sendDocument', 'sendVideo', 'sendSticker', 'sendPoll', 'sendDice', 'sendAudio', 'sendVoice']);

export const topicName = env => String(env.TOPIC_NAME ?? DEFAULT_TOPIC).trim().slice(0, 128);
const isGroup = chatId => Number(chatId) < 0;
const threadGone = d => !d?.ok && /thread not found|TOPIC_DELETED|TOPIC_ID_INVALID/i.test(d?.description || '');
const topicClosed = d => !d?.ok && /TOPIC_CLOSED/i.test(d?.description || '');

function stub(env, chatId) { return env.TOPICS.get(env.TOPICS.idFromName(String(chatId))); }

async function call(env, chatId, path, body = {}) {
  const res = await stub(env, chatId).fetch(`https://topic${path}`, { method: 'POST', body: JSON.stringify({ chat: Number(chatId), ...body }) });
  return res.json();
}

/** The group's Game Arcade topic id (creating the topic if needed), or null to post in the chat itself. */
export async function topicFor(env, chatId, { reset = false } = {}) {
  if (!env.TOPICS || !topicName(env) || !isGroup(chatId)) return null;
  const { threadId } = await call(env, chatId, reset ? '/reset' : '/ensure');
  return threadId || null;
}

/** A human made a topic with the right name: use it instead of making another. */
export async function adoptTopic(env, msg) {
  const made = msg?.forum_topic_created;
  if (!made || !env.TOPICS || !topicName(env) || !isGroup(msg.chat?.id)) return false;
  if (made.name.trim().toLowerCase() !== topicName(env).toLowerCase()) return false;
  await call(env, msg.chat.id, '/adopt', { threadId: msg.message_thread_id });
  return true;
}

/**
 * Post through `send(body)`, moved into the group's topic.
 * `tg(method, body)` is used for reopening a closed topic.
 */
export async function sendToTopic(env, method, body, send, tg) {
  if (!POSTING.has(method) || !isGroup(body?.chat_id)) return send(body);
  const { message_thread_id: _ignored, ...rest } = body;
  let thread = null;
  try { thread = await topicFor(env, body.chat_id); } catch (e) { console.log('topic lookup failed', e.message); }
  if (!thread) return send(body);
  let data = await send({ ...rest, message_thread_id: thread });
  if (threadGone(data)) {
    // Someone deleted the topic: make a new one and try once more.
    try { thread = await topicFor(env, body.chat_id, { reset: true }); } catch { thread = null; }
    data = await send(thread ? { ...rest, message_thread_id: thread } : rest);
  } else if (topicClosed(data) && tg) {
    await tg('reopenForumTopic', { chat_id: body.chat_id, message_thread_id: thread });
    data = await send({ ...rest, message_thread_id: thread });
  }
  if (!data?.ok && (threadGone(data) || topicClosed(data))) data = await send(rest); // last resort: the chat itself
  return data;
}

export class TopicRoom {
  constructor(ctx, env, { now = () => Date.now(), fetch: fetchImpl = (...a) => fetch(...a) } = {}) {
    this.ctx = ctx;
    this.env = env;
    this.now = now;
    this.http = fetchImpl;
    this.pending = null;   // one lookup at a time, so two posts can't create two topics
    this.noForumUntil = 0;
  }

  async tg(method, body) {
    try {
      const res = await this.http(`https://api.telegram.org/bot${this.env.BOT_TOKEN}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      return await res.json();
    } catch (e) { return { ok: false, description: e.message }; }
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    const body = await request.json().catch(() => ({}));
    const name = topicName(this.env);
    if (path === '/adopt' && body.threadId) {
      await this.ctx.storage.put('topic', { id: body.threadId, name });
      this.noForumUntil = 0;
      return Response.json({ threadId: body.threadId });
    }
    if (path === '/reset') {
      await this.ctx.storage.delete('topic');
      this.noForumUntil = 0;
    }
    this.pending ||= this.ensure(body.chat, name).finally(() => { this.pending = null; });
    return Response.json({ threadId: await this.pending });
  }

  async ensure(chat, name) {
    const saved = await this.ctx.storage.get('topic');
    if (saved?.id && saved.name === name) return saved.id;
    if (this.now() < this.noForumUntil) return null;
    const info = await this.tg('getChat', { chat_id: chat });
    if (!info.ok || !info.result?.is_forum) { this.noForumUntil = this.now() + RETRY_NO_FORUM_MS; return null; }
    const made = await this.tg('createForumTopic', { chat_id: chat, name, icon_color: ICON_COLOR });
    if (!made.ok) {
      console.log(`Could not create the "${name}" topic in ${chat} (make the bot an admin with "Manage topics")`, made.description);
      this.noForumUntil = this.now() + RETRY_NO_FORUM_MS;
      return null;
    }
    const id = made.result.message_thread_id;
    await this.ctx.storage.put('topic', { id, name });
    return id;
  }
}
