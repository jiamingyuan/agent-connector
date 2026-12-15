import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  permissionModes, permissionMode, findPermissionMode, findModel, effortLevels, findEffort,
  turnArgs, turnInput, recapArgs, recapInput, usageArgs, compactArgs, modelCheckArgs,
  createEventParser, parseEvent, parseUsageEvent, usageGroups, quotaFor, createCompactParser, modelVerdict,
} from '../antigravity-agent/cli.mjs';
import {
  antigravityHome, listSessions, sessionDigest, sessionStats, transcriptExcerpt, trashSession, cleanupTempConversation,
} from '../antigravity-agent/sessions.mjs';
import { createAgent } from '../antigravity-agent/index.mjs';
import { runBridge, privateEvent } from './harness.mjs';

const config = { agent: 'antigravity', antigravityBin: '/bin/agy', workspace: '/tmp/workspace' };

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
  assert.equal(permissionMode({ ...config, antigravityMode: 'auto' }), 'auto');
  assert.equal(permissionMode({ ...config, antigravityMode: 'auto' }, 'plan'), 'plan');
  assert.equal(permissionMode({ ...config, agyMode: 'plan' }), 'plan', 'the first version\'s setting name still works');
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
  assert.equal(planned[planned.indexOf('--model') + 1], 'gemini-3.8-flash', 'the chosen effort replaces the model id\'s own');
  assert.equal(planned[planned.indexOf('--effort') + 1], 'high');
  const modelOnly = turnArgs(config, 's1', { model: 'gemini-4-neon-high' });
  assert.equal(modelOnly[modelOnly.indexOf('--model') + 1], 'gemini-4-neon-high');
  assert(!modelOnly.includes('--effort'));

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-input-'));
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
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.91, reset_time: '2100-12-05T01:41:25Z' },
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

  assert.deepEqual(modelCheckArgs('gemini-4-neon-high').slice(-2), ['--model', 'gemini-4-neon-high']);
  assert(!modelCheckArgs('gemini-4-neon-high').includes('--effort'), 'the id is checked as given');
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
  const recapModel = model => { const args = recapArgs({ ...config, antigravityModel: model }); return args.slice(args.indexOf('--mode') + 2).join(' '); };
  assert.equal(recapModel(undefined), '--effort low');
  assert.equal(recapModel('gemini-4-neon-high'), '--model gemini-4-neon --effort low');
  assert.equal(recapModel('gemini-pro-orchestrator'), '--model gemini-pro-orchestrator', 'no --effort for a model that takes none');
  assert(recapInput('用户：hi\n助手：hello').includes('前情梗概'));
});

test('sessions reads transcript stats/digest/excerpt and trashes or cleans up conversation files', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-home-'));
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

  // Populate conversation_summaries.db if node:sqlite is available in this Node.js version. Only a
  // missing node:sqlite takes the fallback below; a failed assertion must fail the test.
  let DatabaseSync = null;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Node.js < 22.5 */ }
  if (DatabaseSync) {
    // Antigravity records folders as file URLs of absolute paths; build them for this platform
    // (a drive letter on Windows) so the same checks run everywhere.
    const demo = path.resolve('/srv/demo');
    const projectB = path.resolve('/srv/project-b');
    const workspace = path.resolve('/bridge/workspace');
    const outboxDir = path.join(workspace, 'outbox', '7dcc35a6');
    const attachmentsDir = path.join(workspace, 'attachments', 'abc');
    const uris = dirs => JSON.stringify(dirs.map(dir => pathToFileURL(dir).href));
    const db = new DatabaseSync(path.join(home, 'conversation_summaries.db'));
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY, title text, preview text, step_count integer,
      last_modified_time text, workspace_uris text, status text, parent_conversation_id text, not_fully_idle integer
    )`);
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, 'AGY Adapter', '实现 agy 适配器', 2, '2026-11-29 12:00:00+00:00', uris([demo]), 'CASCADE_RUN_STATUS_IDLE', '', 0);
    db.close();

    const listed = listSessions({ home, exclude: [] });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, id);
    assert.equal(listed[0].name, 'AGY Adapter');
    assert.equal(listed[0].cwd, demo);
    // A session the bridge started lists the turn's outbox first; the working directory is the other one.
    const db2 = new DatabaseSync(path.join(home, 'conversation_summaries.db'));
    db2.prepare('UPDATE conversation_summaries SET workspace_uris = ? WHERE conversation_id = ?')
      .run(uris([outboxDir, attachmentsDir, projectB]), id);
    db2.close();
    assert.equal(listSessions({ home, exclude: [], workspace })[0].cwd, projectB);
    assert.equal(listSessions({ home, exclude: [] })[0].cwd, outboxDir, 'without the workspace nothing is skipped');

    const moved = trashSession(listed[0], trashRoot);
    assert(!fs.existsSync(dbFile));
    assert(!fs.existsSync(path.join(home, 'brain', id)));
    assert(fs.existsSync(path.join(moved.trash, 'restore.json')));
    assert.equal(listSessions({ home, exclude: [] }).length, 0);
  } else {
    // Node.js < 22.5 without node:sqlite: still verify cleanupTempConversation works.
    cleanupTempConversation(home, id);
    assert(!fs.existsSync(dbFile));
    assert(!fs.existsSync(path.join(home, 'brain', id)));
  }
});

test('antigravity-agent runs end-to-end through the real hub and Lark channel', { timeout: 20_000 }, async t => {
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
      config: { agent: 'antigravity', antigravityBin: fakeAgy },
      env: { ANTIGRAVITY_HOME: path.join(root, 'antigravity-home') },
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

// What `agy -p /usage` reports (shape seen with agy 1.5.22; reset times moved to 2100 so they stay ahead): Gemini and Claude/GPT models are counted
// separately; a window that has not started gives 1970-01-01 as its reset time.
const USAGE_GROUPS = [
  { name: 'Gemini Models', description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon)',
    buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.94, reset_time: '2100-12-10T03:07:33Z' },
      { id: 'gemini-5h', window: '5h', remaining_fraction: 0.99, reset_time: '2100-12-04T19:46:03Z' },
    ] },
  { name: 'Claude and GPT models', description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
    buckets: [
      { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.5, reset_time: '2100-12-10T07:09:47Z' },
      { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
    ] },
];

test('the card limits come from the /usage group of the model in use', () => {
  const events = [{ event: 'command_result', command: { name: 'usage', data: { groups: USAGE_GROUPS } } }];
  assert.equal(usageGroups(events), USAGE_GROUPS);
  assert.equal(usageGroups([{ event: 'result', result: { status: 'SUCCESS', response: 'text only' } }]), null);
  const gemini = { fiveHour: { used: 1 - 0.99, resetsAt: Date.parse('2100-12-04T19:46:03Z') / 1000 }, sevenDay: { used: 1 - 0.94, resetsAt: Date.parse('2100-12-10T03:07:33Z') / 1000 } };
  assert.deepEqual(quotaFor(USAGE_GROUPS, 'gemini-4-neon-high'), gemini);
  assert.deepEqual(quotaFor(USAGE_GROUPS, 'gemini-pro-orchestrator'), gemini, 'an id unlike its display name goes by its first word');
  assert.deepEqual(quotaFor(USAGE_GROUPS, 'claude-sonnet-5-5-high'),
    { fiveHour: { used: 0 }, sevenDay: { used: 0.5, resetsAt: Date.parse('2100-12-10T07:09:47Z') / 1000 } }, 'no reset time for a window not started');
  assert.equal(quotaFor(USAGE_GROUPS, 'some-other-model'), undefined);
  assert.equal(quotaFor(USAGE_GROUPS, undefined), undefined);
  assert.equal(quotaFor(null, 'gemini-4-neon-high'), undefined);
});

test('an Antigravity reply card shows the limits of the group its model draws on', { timeout: 20_000 }, async t => {
  const { replies, state } = await runBridge(t, async root => {
    const fakeAgy = path.join(root, 'fake-agy.mjs');
    fs.writeFileSync(fakeAgy, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('/usage')) {
  console.log(JSON.stringify({ event: 'command_result', command: { name: 'usage', data: { groups: ${JSON.stringify(USAGE_GROUPS)} } } }));
  process.exit(0);
}
fs.readFileSync(0, 'utf8');
const model = args[args.indexOf('--model') + 1];
console.log(JSON.stringify({ event: 'init', conversation_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', init: { model } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', status: 'SUCCESS', response: 'answer from ' + model } }));
`, { mode: 0o755 });
    return {
      events: [{ ...privateEvent, content: '你好' }],
      config: { agent: 'antigravity', antigravityBin: fakeAgy, antigravityModel: 'claude-sonnet-5-5-high', replyFormat: 'card' },
      env: { ANTIGRAVITY_HOME: path.join(root, 'antigravity-home') },
    };
  });
  const [answer] = replies;
  assert.equal(answer.format, 'card');
  assert.match(answer.text, /answer from claude-sonnet-5-5-high/);
  assert.match(answer.text, /5 小时额度 <font color='green'>剩 100%<\/font>\n/, 'the Claude group, and no reset time before the window starts');
  assert.match(answer.text, /本周额度 <font color='green'>剩 50%<\/font><font color='grey'> · 12-10 07:09 UTC<\/font>/);
  assert.equal(state.quota.sevenDay.used, 0.5);
});

test('the first version\'s names keep working: agent "agy", agy* settings, AGY_HOME and agy-names.json', () => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-former-'));
  try {
    fs.writeFileSync(path.join(runtime, 'agy-names.json'), JSON.stringify({ 'aaaaaaaa-0000-4000-8000-000000000001': '老名字' }));
    const agent = createAgent({ agyBin: '/bin/agy', agyModel: 'gemini-4-neon-high', agyEffort: 'low', workspace: '/tmp/workspace' }, { env: {}, runtime });
    assert.equal(agent.id, 'antigravity');
    assert.deepEqual(agent.formerIds, ['agy']);
    assert.equal(agent.models.resolve(), 'gemini-4-neon-high');
    assert.equal(agent.efforts.resolve(), 'low');
    assert(!fs.existsSync(path.join(runtime, 'agy-names.json')), 'the old names file is taken over');
    assert.equal(JSON.parse(fs.readFileSync(path.join(runtime, 'antigravity-names.json'), 'utf8'))['aaaaaaaa-0000-4000-8000-000000000001'], '老名字');
    assert.equal(antigravityHome({ AGY_HOME: '/old/home' }), '/old/home');
    assert.equal(antigravityHome({ ANTIGRAVITY_HOME: '/new/home', AGY_HOME: '/old/home' }), '/new/home');
  } finally { fs.rmSync(runtime, { recursive: true, force: true }); }
});

test('a throwaway conversation is only cleaned up by a well-formed ID', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-cleanup-'));
  try {
    const keep = path.join(home, 'brain', 'keep');
    fs.mkdirSync(keep, { recursive: true });
    for (const id of ['..', '../..', 'keep', '', undefined]) cleanupTempConversation(home, id);
    assert(fs.existsSync(keep), 'nothing outside one conversation is removed');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
