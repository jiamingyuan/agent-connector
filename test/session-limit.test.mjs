// /sessions lists every session, not only the ten most recent, and every number in it works.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHub } from '../core/hub.mjs';
import { filterSessions, pickSession, timeAgo, formatSessionList } from '../core/session-list.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('/sessions shows all of them, and /switch reaches the last one by its number', async t => {
  const runtime = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'session-limit-test-')));
  const now = Date.now();
  const list = Array.from({ length: 15 }, (_, i) => ({ id: `0000000${i.toString(16)}-0000-4000-8000-000000000000`.slice(-36).padStart(36, '0'),
    name: `会话 ${i + 1}`, cwd: runtime, file: path.join(runtime, `s${i}.jsonl`), mtimeMs: now - i * 3_600_000, headless: false, named: true }));
  await Promise.all(list.map(session => fs.writeFile(session.file, '{}\n')));
  const sent = [], turns = [];
  let handlers;
  const agent = { id: 'stub', displayName: 'Stub', capabilities: { images: false, files: false },
    runTurn({ sessionId, onSession }) { onSession(sessionId || 'new'); turns.push(sessionId); return { cancel() {}, result: Promise.resolve(`answer in ${sessionId}`) }; },
    sessions: { list: () => list, filter: filterSessions, pick: pickSession, running: () => new Map(), format: formatSessionList, ago: timeAgo,
      resumeHint: id => `stub --resume ${id}`, recap: () => ({ cancel() {}, result: Promise.resolve('梗概') }), digest: () => ({ prompt: '', reply: '' }) } };
  const channel = { id: 'stub', displayName: 'Stub', richText: false, start(h) { handlers = h; h.ready(); }, stop() {},
    send: async entry => { sent.push(entry); }, isPermanentSendError: () => false, acknowledge: async () => {} };
  const hub = createHub({ config: { offerSelfTest: false, workspace: runtime, sessionDir: runtime, turnTimeoutMs: 5000, botName: 'Cora' }, agent, channel, runtime, log() {} });
  hub.start();
  t.after(async () => { hub.shutdown(); await wait(30); await fs.rm(runtime, { recursive: true, force: true }); });
  let n = 0;
  const say = async text => {
    const id = `m${++n}`;
    handlers.message({ id, chatId: 'chat', chatType: 'private', userId: 'u1', kind: 'text', text });
    for (let i = 0; i < 300 && !sent.some(entry => entry.messageId === id); i++) await wait(10);
    await wait(20);
    return sent.filter(entry => entry.messageId === id).map(entry => entry.text).join('\n');
  };
  const shown = await say('/sessions');
  for (let i = 1; i <= 15; i++) assert(shown.includes(`${i}. 会话 ${i} · `), `${i}\n${shown}`);
  assert(!shown.includes('更早的会话'), shown);
  const entered = await say('/switch 15');
  assert(entered.includes('已进入会话「会话 15」'), entered);
});
