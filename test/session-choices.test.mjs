// Model and effort follow the session (2026-12-03): each session keeps its own /model and /effort,
// a new session starts from the defaults, and a chat that moves between sessions takes each one's.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHub } from '../core/hub.mjs';
import { filterSessions, pickSession, timeAgo, formatSessionList } from '../core/session-list.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function setup(t, saved) {
  const runtime = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'session-choices-test-')));
  if (saved) await fs.writeFile(path.join(runtime, 'state.json'), JSON.stringify(saved));
  const turns = [], sent = [], catalog = [];
  let handlers, counter = 0;
  const agent = { id: 'stub', displayName: 'Stub', capabilities: { images: false, files: false },
    runTurn({ sessionId, cwd, text, model, effort, onSession }) {
      const id = sessionId || `session-${++counter}`;
      if (!catalog.some(session => session.id === id)) {
        const file = path.join(runtime, `${id}.jsonl`);
        writeFileSync(file, '{}\n');
        catalog.push({ id, name: `会话 ${catalog.length + 1}`, cwd, file, mtimeMs: Date.now(), headless: false, named: true });
      }
      onSession(id);
      turns.push({ id, text: text.split('\n')[0], model: model ?? null, effort: effort ?? null });
      return { cancel() {}, result: Promise.resolve(`answer in ${id}`) };
    },
    models: { descriptions: { fast: '快', smart: '聪明' }, resolve: override => override, find: name => (['fast', 'smart'].includes(name) ? name : null) },
    efforts: { descriptions: { low: '少', high: '多' }, resolve: override => override, find: name => (['low', 'high'].includes(name) ? name : null) },
    sessions: { list: () => catalog, filter: filterSessions, pick: pickSession, running: () => new Map(), format: formatSessionList, ago: timeAgo,
      resumeHint: id => `stub --resume ${id}`, recap: () => ({ cancel() {}, result: Promise.resolve('梗概') }), digest: () => ({ prompt: '', reply: '' }),
      trash: session => { catalog.splice(catalog.indexOf(session), 1); return { trash: runtime }; } } };
  const channel = { id: 'stub', displayName: 'Stub', richText: false, threads: true, start(h) { handlers = h; h.ready(); }, stop() {},
    send: async entry => { sent.push(entry); }, isPermanentSendError: () => false, acknowledge: async () => {} };
  const hub = createHub({ config: { offerSelfTest: false, workspace: runtime, sessionDir: runtime, turnTimeoutMs: 5000, botName: 'Cora' }, agent, channel, runtime, log() {} });
  hub.start();
  t.after(async () => { hub.shutdown(); await wait(30); await fs.rm(runtime, { recursive: true, force: true }); });
  let n = 0;
  const say = async (text, { chat = 'chat', thread } = {}) => {
    const id = `m${++n}`;
    handlers.message({ id, chatId: chat, chatType: 'private', userId: 'u1', kind: 'text', text, ...(thread ? { thread } : {}) });
    for (let i = 0; i < 300 && !sent.some(entry => entry.messageId === id); i++) await wait(10);
    await wait(20);
    return { id, text: sent.filter(entry => entry.messageId === id).map(entry => entry.text).join('\n') };
  };
  const state = async () => JSON.parse(await fs.readFile(path.join(runtime, 'state.json'), 'utf8'));
  return { say, turns, state, catalog };
}

test('each session keeps its own model and effort; /new starts from the defaults; /switch brings a session\'s back', async t => {
  const { say, turns, state } = await setup(t);
  // Chosen before the session exists: held for it, and it becomes the session's own.
  assert.match((await say('/model smart')).text, /^已将当前会话的模型切换为 smart/);
  await say('第一条');
  await say('/effort high');
  await say('第二条');
  // A new session starts from the defaults.
  await say('/new');
  await say('第三条');
  await say('/model fast');
  await say('第四条');
  // Back in the first session: its model and effort again.
  await say('/switch 会话 1');
  await say('第五条');
  const status = (await say('/status')).text;
  assert(status.includes('模型：smart（/model 切换）') && status.includes('推理深度：high（/effort 切换）'), status);
  assert.deepEqual(turns.map(turn => [turn.text, turn.id, turn.model, turn.effort]), [
    ['第一条', 'session-1', 'smart', null],
    ['第二条', 'session-1', 'smart', 'high'],
    ['第三条', 'session-2', null, null],
    ['第四条', 'session-2', 'fast', null],
    ['第五条', 'session-1', 'smart', 'high'],
  ]);
  const saved = await state();
  assert.deepEqual(saved.sessionChoices, { 'session-1': { model: 'smart', effort: 'high' }, 'session-2': { model: 'fast' } });
  assert.equal(saved.sessions.chat.choices, undefined, 'nothing waits on the chat once the session exists');
});

test('a /to thread uses its session\'s settings, another chat in the same session shares them, and a deleted session forgets them', async t => {
  const { say, turns, state } = await setup(t);
  await say('/model smart', { chat: 'a' });
  await say('第一条', { chat: 'a' });              // session-1 for chat a, model smart
  await say('/new', { chat: 'a' });
  await say('第二条', { chat: 'a' });              // session-2, defaults
  const opened = await say('/to 会话 1 话题里', { chat: 'a' });
  await say('接着', { chat: 'a', thread: opened.id });
  await say('/effort low', { chat: 'a', thread: opened.id });   // set inside the thread: belongs to session-1
  await say('再接着', { chat: 'a', thread: opened.id });
  await say('主聊天', { chat: 'a' });              // still session-2, still defaults
  await say('/switch 会话 1', { chat: 'b' });       // another chat enters session-1
  await say('另一个聊天', { chat: 'b' });
  assert.deepEqual(turns.map(turn => [turn.text, turn.id, turn.model, turn.effort]), [
    ['第一条', 'session-1', 'smart', null],
    ['第二条', 'session-2', null, null],
    ['话题里', 'session-1', 'smart', null],
    ['接着', 'session-1', 'smart', null],
    ['再接着', 'session-1', 'smart', 'low'],
    ['主聊天', 'session-2', null, null],
    ['另一个聊天', 'session-1', 'smart', 'low'],
  ]);
  await say('/new', { chat: 'b' });
  await say('/delete 会话 1', { chat: 'b' });
  const confirmed = await say('/delete 会话 1 确认', { chat: 'b' });
  assert(confirmed.text.includes('已删除') || confirmed.text.includes('移到'), confirmed.text);
  assert.equal((await state()).sessionChoices['session-1'], undefined);
});

test('choices kept per chat before the upgrade move to the chat\'s session, or wait for its next new one', async t => {
  const saved = { seen: [], outbox: [], models: { chat: 'smart', idle: 'fast' }, efforts: { chat: 'high' },
    sessions: { chat: { id: 'session-9', cwd: os.tmpdir(), name: '旧会话' } } };
  const { say, turns, state } = await setup(t, saved);
  await say('继续', { chat: 'chat' });
  await say('开始', { chat: 'idle' });
  assert.deepEqual(turns.map(turn => [turn.text, turn.id, turn.model, turn.effort]), [
    ['继续', 'session-9', 'smart', 'high'],
    ['开始', 'session-1', 'fast', null],
  ]);
  const after = await state();
  assert.deepEqual([after.models, after.efforts], [{}, {}]);
  assert.deepEqual(after.sessionChoices, { 'session-9': { model: 'smart', effort: 'high' }, 'session-1': { model: 'fast' } });
});
