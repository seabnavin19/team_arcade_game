import { describe, it, expect, beforeEach } from 'vitest';
import { TopicRoom, sendToTopic, adoptTopic, topicFor } from '../telegram/topic.js';
import { createHandler } from '../telegram/app.js';

const GROUP = -100123;
let sent, forum, canCreate, nextThread, clock, failNext;

async function fakeFetch(url, init = {}) {
  const u = new URL(url);
  const method = u.pathname.split('/').pop();
  const body = init.body && typeof init.body === 'string' ? JSON.parse(init.body) : {};
  sent.push({ method, body });
  const ok = result => new Response(JSON.stringify({ ok: true, result }));
  if (method === 'getChat') return ok({ id: body.chat_id, is_forum: forum });
  if (method === 'createForumTopic') {
    if (!canCreate) return new Response(JSON.stringify({ ok: false, description: 'Bad Request: not enough rights to create a topic' }));
    return ok({ message_thread_id: nextThread++, name: body.name });
  }
  if (method === 'getMe') return ok({ username: 'TeamArcadeBot' });
  if (failNext) { const d = failNext; failNext = null; return new Response(JSON.stringify({ ok: false, description: d })); }
  return ok({ message_id: 1 });
}

// A fake Durable Object namespace: one TopicRoom per name, with its own storage.
function topicsNamespace() {
  const rooms = new Map();
  const env = { BOT_TOKEN: '1:x' };
  const ns = {
    idFromName: n => n,
    get: id => {
      if (!rooms.has(id)) {
        const store = new Map();
        const ctx = { storage: { get: async k => structuredClone(store.get(k)), put: async (k, v) => { store.set(k, structuredClone(v)); }, delete: async k => { store.delete(k); } } };
        rooms.set(id, new TopicRoom(ctx, env, { now: () => clock, fetch: fakeFetch }));
      }
      const room = rooms.get(id);
      return { fetch: (url, init) => room.fetch(new Request(url, init)) };
    },
  };
  return { ns, env };
}

const raw = async (method, body) => (await fakeFetch(`https://api.telegram.org/bot1:x/${method}`, { method: 'POST', body: JSON.stringify(body) })).json();
const posts = () => sent.filter(s => s.method === 'sendMessage');

let env;
beforeEach(() => {
  sent = []; forum = true; canCreate = true; nextThread = 77; clock = 0; failNext = null;
  const t = topicsNamespace();
  env = { ...t.env, TOPICS: t.ns };
});

const send = body => sendToTopic(env, 'sendMessage', body, b => raw('sendMessage', b), raw);

describe('Game Arcade topic', () => {
  it('creates the topic the first time, then reuses it', async () => {
    await send({ chat_id: GROUP, text: 'one' });
    await send({ chat_id: GROUP, text: 'two' });
    const made = sent.filter(s => s.method === 'createForumTopic');
    expect(made).toHaveLength(1);
    expect(made[0].body).toMatchObject({ chat_id: GROUP, name: 'Game Arcade' });
    expect(posts().map(p => p.body.message_thread_id)).toEqual([77, 77]);
  });

  it('two posts at the same moment still make only one topic', async () => {
    await Promise.all([send({ chat_id: GROUP, text: 'a' }), send({ chat_id: GROUP, text: 'b' })]);
    expect(sent.filter(s => s.method === 'createForumTopic')).toHaveLength(1);
    expect(posts().every(p => p.body.message_thread_id === 77)).toBe(true);
  });

  it('moves a reply from another topic into Game Arcade', async () => {
    await send({ chat_id: GROUP, text: 'hi', message_thread_id: 5 });
    expect(posts()[0].body.message_thread_id).toBe(77);
  });

  it('makes a new topic when the old one was deleted', async () => {
    await send({ chat_id: GROUP, text: 'one' });
    failNext = 'Bad Request: message thread not found';
    const res = await send({ chat_id: GROUP, text: 'two' });
    expect(res.ok).toBe(true);
    expect(sent.filter(s => s.method === 'createForumTopic')).toHaveLength(2);
    expect(posts().at(-1).body.message_thread_id).toBe(78);
  });

  it('reopens a closed topic', async () => {
    await send({ chat_id: GROUP, text: 'one' });
    failNext = 'Bad Request: TOPIC_CLOSED';
    await send({ chat_id: GROUP, text: 'two' });
    expect(sent.find(s => s.method === 'reopenForumTopic').body).toEqual({ chat_id: GROUP, message_thread_id: 77 });
    expect(posts().at(-1).body).toMatchObject({ text: 'two', message_thread_id: 77 });
  });

  it('posts in the chat as before when the group has no Topics, or the bot cannot make one', async () => {
    forum = false;
    await send({ chat_id: GROUP, text: 'plain' });
    expect(posts()[0].body.message_thread_id).toBeUndefined();
    forum = true; canCreate = false; clock += 10 * 60e3;
    await send({ chat_id: GROUP, text: 'still plain' });
    expect(posts()[1].body.message_thread_id).toBeUndefined();
  });

  it('leaves private chats, edits and other calls alone', async () => {
    await send({ chat_id: 42, text: 'dm' });
    await sendToTopic(env, 'editMessageText', { chat_id: GROUP, message_id: 3, text: 'x' }, b => raw('editMessageText', b), raw);
    expect(sent.some(s => s.method === 'getChat')).toBe(false);
    expect(sent.find(s => s.method === 'editMessageText').body.message_thread_id).toBeUndefined();
  });

  it('uses a Game Arcade topic a person made instead of making another', async () => {
    await adoptTopic(env, { chat: { id: GROUP }, message_thread_id: 9, forum_topic_created: { name: 'game arcade' } });
    await send({ chat_id: GROUP, text: 'hi' });
    expect(sent.some(s => s.method === 'createForumTopic')).toBe(false);
    expect(posts()[0].body.message_thread_id).toBe(9);
  });

  it('TOPIC_NAME="" turns it off', async () => {
    expect(await topicFor({ ...env, TOPIC_NAME: '' }, GROUP)).toBeNull();
  });

  it('the bot sends /arcade into the topic', async () => {
    const handler = createHandler({ fetch: fakeFetch });
    const full = { ...env, DATA_TOKEN: 'x', ARCADE_SECRET: 'a-very-long-test-secret-123', GITHUB_REPO: 'me/repo', GAME_SHORT_NAME: 'arcade' };
    const { deriveKeys } = await import('../telegram/token.js');
    const keys = await deriveKeys(full.ARCADE_SECRET);
    const ctx = { waitUntil() {} };
    await handler.fetch(new Request('https://w/telegram', {
      method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': keys.webhookSecret },
      body: JSON.stringify({ update_id: 1, message: { message_id: 1, chat: { id: GROUP, type: 'supergroup' }, from: { id: 1, first_name: 'Dara' }, text: '/help' } }),
    }), full, ctx);
    expect(posts()[0].body.message_thread_id).toBe(77);
  });
});
