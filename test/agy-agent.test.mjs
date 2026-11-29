import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  permissionModes, permissionMode, findPermissionMode, findModel, effortLevels, findEffort,
  turnArgs, turnInput, recapArgs, recapInput, usageArgs, compactArgs, modelCheckArgs,
  createEventParser, parseEvent, parseUsageEvent, createCompactParser, modelVerdict,
} from '../agy-agent/cli.mjs';
import {
  listSessions, sessionDigest, sessionStats, transcriptExcerpt, trashSession, cleanupTempConversation,
} from '../agy-agent/sessions.mjs';
import { createAgent } from '../agy-agent/index.mjs';
import { runBridge, privateEvent } from './harness.mjs';

const config = { agent: 'agy', agyBin: '/bin/agy', workspace: '/tmp/workspace' };

test('turnArgs uses stream-json stdin/stdout, explicit resume and safe sandboxed defaults', () => {
  const args = turnArgs(config, 'conv-1');
  assert.deepEqual(args.slice(0, 4), ['--input-format', 'stream-json', '--output-format', 'stream-json']);
  assert.equal(args[args.indexOf('--mode') + 1], 'accept-edits');
  assert(args.includes('--sandbox'));
  assert(!args.includes('--dangerously-skip-permissions'));
  assert.deepEqual(args.slice(-2), ['--resume', 'conv-1']);
  assert(!turnArgs(config, null).includes('--resume'));
});

test('modes, models and efforts resolve config defaults, overrides and aliases', () => {
  assert.equal(permissionMode(config), 'accept-edits');
  assert.equal(permissionMode({ ...config, agyMode: 'auto' }), 'auto');
  assert.equal(permissionMode({ ...config, agyMode: 'auto' }, 'plan'), 'plan');
  assert.throws(() => permissionMode(config, 'invalid'), /Unsupported Antigravity mode/);
  assert.deepEqual(Object.keys(permissionModes), ['accept-edits', 'auto', 'plan', 'bypassPermissions']);
  assert.equal(findPermissionMode('ACCEPT'), 'accept-edits');
  assert.equal(findPermissionMode('acceptedits'), 'accept-edits');
  assert.equal(findPermissionMode('Plan'), 'plan');
  assert.equal(findPermissionMode('bypass'), 'bypassPermissions');
  assert.equal(findPermissionMode('unknown'), null);

  const bypass = turnArgs(config, 's1', { mode: 'bypassPermissions' });
  assert(bypass.includes('--dangerously-skip-permissions'));
  assert(!bypass.includes('--mode'));

  const planned = turnArgs(config, 's1', { mode: 'plan', model: 'gemini-3.8-flash-low', effort: 'high' });
  assert.equal(planned[planned.indexOf('--mode') + 1], 'plan');
  assert.equal(planned[planned.indexOf('--model') + 1], 'gemini-3.8-flash-low');
  assert.equal(planned[planned.indexOf('--effort') + 1], 'high');

  assert.equal(findModel('gemini-4-neon-high'), 'gemini-4-neon-high');
  assert.equal(findModel('bad model; rm'), null);
  assert.equal(findEffort('XHIGH'), 'xhigh');
  assert.equal(findEffort('ultra'), null);
  assert.deepEqual(Object.keys(effortLevels), ['low', 'medium', 'high', 'xhigh', 'max']);
});

test('turnArgs scopes outbox write_file allow rules and --add-dir for attachments', () => {
  const args = turnArgs(config, null, {
    cwd: '/srv/project',
    images: [{ path: '/tmp/workspace/attachments/pic.png', mediaType: 'image/png', data: '' }],
    outbox: '/tmp/workspace/outbox/t1',
  });
  const addDirs = args.flatMap((value, index) => (value === '--add-dir' ? [args[index + 1]] : []));
  assert(addDirs.some(dir => dir.endsWith('/attachments')));
  assert(addDirs.some(dir => dir.endsWith('/outbox/t1')));
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.equal(settings.toolPermission, 'proceed-in-sandbox');
  assert.equal(settings.allowNonWorkspaceAccess, true);
  assert(settings.permissions.allow.some(rule => rule.startsWith('write_file(') && rule.includes('/outbox/t1/')));
});

test('turnInput wraps NDJSON user event with image paths and optional workspace instructions', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-input-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const instr = path.join(dir, 'AGENTS.md');
  fs.writeFileSync(instr, 'Always answer concisely.');
  const raw = turnInput('看下图', [{ path: '/w/attachments/a.png', mediaType: 'image/png' }], instr);
  assert(raw.endsWith('\n'));
  const parsed = JSON.parse(raw);
  assert.equal(parsed.event, 'user');
  assert(parsed.message.content.includes('看下图'));
  assert(parsed.message.content.includes('/w/attachments/a.png'));
  assert(parsed.message.content.includes('view_file'));
  assert(parsed.message.content.includes('Always answer concisely.'));
});

test('createEventParser sums per-turn step usage rather than cumulative result.usage and flags denied_actions', () => {
  const parse = createEventParser();
  assert.deepEqual(parse({ event: 'init', conversation_id: 'c1', init: { model: 'gemini-3.8-flash-low' } }),
    { ready: true, sessionId: 'c1', stats: { model: 'gemini-3.8-flash-low' } });
  assert.deepEqual(parse({
    event: 'step_update',
    step_update: { step_type: 'agent_response', state: 'DONE', usage: { input_tokens: 1200, output_tokens: 50, cache_read_tokens: 8000 } },
  }), { stats: { context: 9200 } });
  // Result usage is cumulative across prior turns; per-turn stats should reflect only this turn's step totals.
  const done = parse({
    event: 'result',
    result: { conversation_id: 'c1', status: 'SUCCESS', response: 'OK', usage: { input_tokens: 99999, output_tokens: 999, cache_read_tokens: 88888 } },
  });
  assert.equal(done.completed, true);
  assert.equal(done.failed, false);
  assert.equal(done.text, 'OK');
  assert.deepEqual(done.stats, { turn: { output: 50, newInput: 1200, cacheRead: 8000 } });

  const denied = parseEvent({
    event: 'result',
    result: { conversation_id: 'c1', status: 'SUCCESS', response: '', denied_actions: [{ action: 'write_file', display_name: 'Edit' }] },
  });
  assert.equal(denied.completed, false);
  assert.equal(denied.failed, true);
  assert.match(denied.errorText, /Edit/);
});

test('/usage, /compact and /model check parse agy stream-json envelopes cleanly', () => {
  assert.deepEqual(usageArgs(), ['-p', '/usage', '--output-format', 'stream-json']);
  const usageOut = parseUsageEvent({
    event: 'result',
    result: {
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [{
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.93, reset_time: '2026-11-29T16:38:10Z' },
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.91, reset_time: '2026-12-05T01:41:25Z' },
            ],
          }],
        },
      },
    },
  });
  assert(usageOut.text.includes('Gemini Models'));
  assert(usageOut.text.includes('5 小时额度：剩余 93%'));
  assert(usageOut.text.includes('本周额度：剩余 91%'));

  assert.deepEqual(compactArgs('s1', '保留设计'), ['-p', '/compact 保留设计', '--output-format', 'stream-json', '--resume', 's1']);
  const compactParse = createCompactParser();
  assert.deepEqual(compactParse({ event: 'init' }), { ready: true });
  assert.deepEqual(compactParse({
    event: 'step_update',
    step_update: { step_type: 'checkpoint', state: 'DONE', usage: { input_tokens: 11000, cache_read_tokens: 1000, output_tokens: 500 } },
  }), { stats: { context: 500 } });
  const compacted = compactParse({ event: 'result', result: { status: 'SUCCESS', response: '' } });
  assert.equal(compacted.completed, true);
  assert(compacted.text.includes('12,000') && compacted.text.includes('500'));

  assert(modelCheckArgs('bad-model').includes('--model'));
  assert.equal(modelVerdict({
    code: 1,
    events: [{ event: 'result', result: { status: 'ERROR', error: 'invalid model selection: model bad-model is not recognized as a known model' } }],
  }).ok, false);
  assert.deepEqual(modelVerdict({
    code: 0,
    events: [{ event: 'result', result: { status: 'SUCCESS', conversation_id: 'tmp-1', response: 'OK' } }],
  }), { ok: true, conversationId: 'tmp-1' });
  assert.equal(modelVerdict({ code: 1, events: [], timedOut: true }).ok, null);

  assert(recapArgs(config).includes('--mode'));
  assert(recapInput('用户：hi\n助手：hello').includes('前情梗概'));
});

test('sessions reads transcript stats/digest/excerpt and trashes or cleans up conversation files', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-home-'));
  const trashRoot = path.join(home, 'trash');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = '11111111-2222-3333-4444-555555555555';
  const convDir = path.join(home, 'conversations');
  const logDir = path.join(home, 'brain', id, '.system_generated', 'logs');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const dbFile = path.join(convDir, `${id}.db`);
  fs.writeFileSync(dbFile, 'fake-db');
  fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\n实现 agy 适配器\n</USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', input_tokens: 2000, cache_read_tokens: 6000, output_tokens: 120, content: '已经规划好了接口。' }),
  ].join('\n') + '\n');

  assert.deepEqual(sessionStats(dbFile), { model: 'gemini-4-neon-high', context: 8000 });
  assert.deepEqual(sessionDigest(dbFile), { prompt: '实现 agy 适配器', reply: '已经规划好了接口。' });
  assert(transcriptExcerpt(home, id).includes('实现 agy 适配器'));

  // Populate conversation_summaries.db if node:sqlite is available in this Node.js version.
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(home, 'conversation_summaries.db'));
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY, title text, preview text, step_count integer,
      last_modified_time text, workspace_uris text, status text, parent_conversation_id text, not_fully_idle integer
    )`);
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, 'AGY Adapter', '实现 agy 适配器', 2, '2026-11-29 12:00:00+00:00', '["file:///srv/demo"]', 'CASCADE_RUN_STATUS_IDLE', '', 0);
    db.close();

    const listed = listSessions({ home, exclude: [] });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, id);
    assert.equal(listed[0].name, 'AGY Adapter');
    assert.equal(listed[0].cwd, '/srv/demo');

    const moved = trashSession(listed[0], trashRoot);
    assert(!fs.existsSync(dbFile));
    assert(!fs.existsSync(path.join(home, 'brain', id)));
    assert(fs.existsSync(path.join(moved.trash, 'restore.json')));
    assert.equal(listSessions({ home, exclude: [] }).length, 0);
  } catch {
    // Node.js < 22.5 without node:sqlite: still verify cleanupTempConversation works.
    cleanupTempConversation(home, id);
    assert(!fs.existsSync(dbFile));
    assert(!fs.existsSync(path.join(home, 'brain', id)));
  }
});

test('agy-agent runs end-to-end through the real hub and Lark channel', { timeout: 20_000 }, async t => {
  const { replies, state } = await runBridge(t, async root => {
    const fakeAgy = path.join(root, 'fake-agy.mjs');
    fs.writeFileSync(fakeAgy, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, 'utf8').trim();
const resumeAt = args.indexOf('--resume');
const sessionId = resumeAt >= 0 ? args[resumeAt + 1] : 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
if (args.includes('/usage')) {
  console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', command: { name: 'usage', data: {
    groups: [{ name: 'Gemini Models', buckets: [{ id: 'g5h', window: '5h', remaining_fraction: 0.9, reset_time: '2026-11-29T16:00:00Z' }] }],
  } } } }));
  process.exit(0);
}
const compactArg = args.find(a => a.startsWith('/compact'));
if (compactArg) {
  console.log(JSON.stringify({ event: 'init', conversation_id: sessionId, init: {} }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'checkpoint', state: 'DONE', usage: { input_tokens: 4000, cache_read_tokens: 0, output_tokens: 400 } } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: sessionId, status: 'SUCCESS', response: '' } }));
  process.exit(0);
}
const msg = JSON.parse(stdin);
const prompt = msg.message.content.split('\\n\\n[')[0];
const model = args.includes('--model') ? args[args.indexOf('--model') + 1] : 'gemini-3.8-flash-low';
console.log(JSON.stringify({ event: 'init', conversation_id: sessionId, init: { model } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', usage: { input_tokens: 100, output_tokens: 10, cache_read_tokens: 500 } } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: sessionId, status: 'SUCCESS', response: \`AGY(\${model}): \${prompt}\`, usage: { input_tokens: 100, output_tokens: 10, cache_read_tokens: 500 } } }));
`, { mode: 0o755 });

    const steps = ['你好 AGY', '/usage', '/compact', '/rename 我的任务', '/status'];
    return {
      events: steps.map(content => ({ ...privateEvent, content })),
      config: { agent: 'agy', agyBin: fakeAgy },
      env: { AGY_HOME: path.join(root, 'agy-home') },
    };
  });

  const texts = replies.map(r => r.text);
  assert(texts[0].includes('AGY(gemini-3.8-flash-low): 你好 AGY'));
  assert(texts[1].includes('5 小时额度：剩余 90%'));
  assert(texts[2].includes('已压缩会话上下文'));
  assert(texts[3].includes('我的任务'));
  assert(texts[4].includes('Agent：Antigravity'));
  assert.equal(state.sessions.oc_private.id, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
});
