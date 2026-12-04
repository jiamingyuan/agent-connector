// Entry point: reads config.json, loads the configured agent adapter (config.agent, e.g. claude-code)
// and one channel adapter per bot (config.channel, or each entry of config.bots) and connects them
// through the hub.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHub } from './core/hub.mjs';
import { loadAgent, loadChannel } from './core/registry.mjs';
import { botConfigs } from './core/bots.mjs';
import { createFileLinks } from './core/file-links.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
const runtime = path.join(root, 'runtime');
fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
const lockFile = path.join(runtime, 'bridge.pid');
const env = { ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' };
delete env.CODEX_THREAD_ID;
// The service may be (re)started from inside a Claude Code or Antigravity session; that session's
// identity must not leak into the agents spawned here.
for (const name of ['CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN', 'ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN', 'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_PROJECT_ID']) delete env[name];

function log(type, fields = {}) {
  // A caller's `type` field (error subtype) must not overwrite the event name.
  const { type: detail, ...rest } = fields;
  console.log(JSON.stringify({ time: new Date().toISOString(), type, ...(detail === undefined ? {} : { detail }), ...rest }));
}
function claimLock() {
  try { fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const pid = Number(fs.readFileSync(lockFile, 'utf8'));
    let alive = false;
    try { if (pid > 0) { process.kill(pid, 0); alive = true; } } catch (e) { if (e.code !== 'ESRCH') throw e; }
    if (alive) throw new Error(`Bridge already running (PID ${pid})`);
    fs.unlinkSync(lockFile);
    fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx', mode: 0o600 });
  }
}

// Download links for files too large for the chat, shared by all bots (core/file-links.mjs).
const fileLinks = config.fileLinks ? createFileLinks({ ...config.fileLinks, dir: path.join(runtime, 'links'), log }) : null;
const context = { root, runtime, env, log, fileLinks };
const agent = (await loadAgent(config)).createAgent(config, context);
// One channel instance per bot; a bot's log lines carry its id.
const bots = [];
for (const bot of botConfigs(config)) {
  const botLog = bot.id ? (type, fields = {}) => log(type, { bot: bot.id, ...fields }) : log;
  bots.push({ ...bot, channel: (await loadChannel(bot.config)).createChannel(bot.config, { ...context, log: botLog }) });
}
const hub = createHub({ config, agent, bots, runtime, log });

claimLock();
fileLinks?.start();
let stopping = false;
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  hub.shutdown();
  fileLinks?.stop();
  log('stopped', { signal });
  if (fs.existsSync(lockFile) && fs.readFileSync(lockFile, 'utf8') === String(process.pid)) fs.unlinkSync(lockFile);
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
// The built-in supervisor asks over its channel: Windows has no SIGTERM to ask with.
process.on('message', message => { if (message?.type === 'shutdown') shutdown('supervisor'); });
log('started', { botName: bots.map(bot => bot.name).join(', '), workspace: config.workspace, agent: agent.id, channel: [...new Set(bots.map(bot => bot.channel.id))].join(', ') });
hub.start();
