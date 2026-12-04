// Read-only catalog of this machine's Antigravity CLI (`agy`) sessions, used by /sessions,
// /switch, /rename and /delete. Reads ~/.gemini/antigravity-cli/conversation_summaries.db
// (via Node.js built-in `node:sqlite` when available) and each conversation's plain JSONL log
// under brain/<id>/.system_generated/logs/transcript.jsonl. Every read is best-effort: a missing
// or changed file only hides that session or its details.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clip, safeLabel } from '../core/text.mjs';
import { trashFiles } from '../core/session-list.mjs';

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Node.js < 22.5 */ }

const uuidFile = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db$/i;
const bridgeNotes = /\n\n\[(?:桥接|飞书)[^\]\n]*\][\s\S]*$/u;
const userRequestTag = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const transcriptCache = new Map();

// ANTIGRAVITY_HOME, or AGY_HOME as the first version called it.
export function antigravityHome(env = process.env) {
  return env.ANTIGRAVITY_HOME || env.AGY_HOME || path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

export const conversationFile = (home, id) => path.join(home, 'conversations', `${id}.db`);
export const brainDir = (home, id) => path.join(home, 'brain', id);
export const transcriptFile = (home, id) => path.join(home, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');

function stripUserPrompt(raw) {
  const inner = userRequestTag.exec(String(raw || ''))?.[1] ?? String(raw || '');
  return inner.replace(/^\/plan\s+/i, '').replace(bridgeNotes, '').trim();
}

// The folders a conversation was given: its working directory, plus the ones the bridge adds with
// --add-dir for a single turn (the turn's outbox and received files, under <workspace>/outbox and
// <workspace>/attachments). Antigravity lists the added ones first (seen with agy 1.5.22), and they
// are deleted after the turn, so the working directory is the first folder outside them.
const TURN_FOLDERS = ['outbox', 'attachments'];
function parseWorkspaceUri(raw, workspace) {
  let uris;
  try { uris = JSON.parse(raw || '[]'); } catch { return ''; }
  if (!Array.isArray(uris)) return '';
  const dirs = uris.map(uri => String(uri || '')).filter(Boolean).map(uri => {
    try { return uri.startsWith('file://') ? fileURLToPath(uri) : uri; } catch { return ''; }
  }).filter(Boolean);
  const bases = workspace ? TURN_FOLDERS.flatMap(name => {
    const base = path.join(workspace, name);
    let real = base;
    try { real = fs.realpathSync(base); } catch { /* not created yet */ }
    return [base, real];
  }) : [];
  const forOneTurn = dir => bases.some(base => dir === base || dir.startsWith(base + path.sep));
  return dirs.find(dir => !forOneTurn(dir)) || dirs.at(-1) || '';
}

// Reads transcript.jsonl for one conversation (cached by size and mtime).
export function inspectTranscript(file) {
  let stat;
  try { stat = fs.statSync(file); } catch { return {}; }
  const cached = transcriptCache.get(file);
  if (cached?.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.facts;
  const facts = { mtimeMs: stat.mtimeMs, firstPrompt: '', lastPrompt: '', lastReply: '', replies: 0, entries: [] };
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      let step;
      try { step = JSON.parse(line); } catch { continue; }
      if (step.type === 'USER_INPUT' && step.source === 'USER_EXPLICIT' && typeof step.content === 'string') {
        const text = stripUserPrompt(step.content);
        if (text) {
          facts.firstPrompt ||= text;
          facts.lastPrompt = text;
          facts.entries.push({ role: 'user', text });
        }
      } else if (step.type === 'PLANNER_RESPONSE' && step.status === 'DONE') {
        if (typeof step.model === 'string' && step.model) facts.model = step.model;
        const input = Number.isFinite(step.input_tokens) ? step.input_tokens : 0;
        const cache = Number.isFinite(step.cache_read_tokens) ? step.cache_read_tokens : 0;
        if (input || cache) facts.context = input + cache;
        const reply = typeof step.content === 'string' ? step.content.trim() : '';
        if (reply) {
          facts.replies++;
          facts.lastReply = reply;
          facts.entries.push({ role: 'assistant', text: reply });
        }
      } else if (step.type === 'CHECKPOINT' && step.status === 'DONE' && typeof step.content === 'string' && step.content.trim()) {
        facts.entries.push({ role: 'checkpoint', text: step.content.trim() });
      }
    }
  } catch { /* unreadable while agy writes */ }
  transcriptCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, facts });
  return facts;
}

// Reads conversation metadata from conversation_summaries.db when node:sqlite is available.
function readSummaries(home, workspace) {
  const byId = new Map();
  if (!DatabaseSync) return byId;
  const dbPath = path.join(home, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return byId;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(`SELECT conversation_id, title, preview, step_count, last_modified_time,
      workspace_uris, status, parent_conversation_id, not_fully_idle FROM conversation_summaries`).all();
    for (const row of rows) {
      const id = String(row.conversation_id || '').toLowerCase();
      if (!id) continue;
      const ms = Date.parse(String(row.last_modified_time || '').replace(' ', 'T'));
      byId.set(id, {
        id,
        title: String(row.title || '').trim(),
        preview: String(row.preview || '').trim(),
        stepCount: Number(row.step_count) || 0,
        mtimeMs: Number.isFinite(ms) && ms > 0 ? ms : 0,
        cwd: parseWorkspaceUri(row.workspace_uris, workspace),
        status: String(row.status || ''),
        child: Boolean(row.parent_conversation_id),
        busy: Boolean(row.not_fully_idle) || /RUNNING/i.test(String(row.status || '')),
      });
    }
  } catch { /* locked or schema changed */ } finally { try { db?.close(); } catch { /* ignore */ } }
  return byId;
}

// Lists sessions with at least one conversation exchange, most recently active first.
export function listSessions({ home = antigravityHome(), exclude = [], names = {}, workspace } = {}) {
  const skipped = new Set(exclude.map(dir => path.resolve(dir)));
  const summaries = readSummaries(home, workspace);
  let files = [];
  try { files = fs.readdirSync(path.join(home, 'conversations')); } catch { return []; }
  const sessions = [];
  for (const name of files) {
    const id = uuidFile.exec(name)?.[1]?.toLowerCase();
    if (!id) continue;
    const file = conversationFile(home, id);
    const summary = summaries.get(id);
    if (summary?.child) continue;
    const transcript = inspectTranscript(transcriptFile(home, id));
    if (!transcript.replies && !(summary?.stepCount > 0)) continue;
    const cwd = summary?.cwd || '';
    if (!cwd || skipped.has(path.resolve(cwd))) continue;
    let fileMtime = 0;
    try { fileMtime = fs.statSync(file).mtimeMs; } catch { continue; }
    const mtimeMs = Math.max(summary?.mtimeMs || 0, transcript.mtimeMs || 0, fileMtime);
    const given = names[id] || summary?.title || '';
    const fallback = (transcript.firstPrompt || summary?.preview || '').split('\n')[0];
    sessions.push({
      id,
      file,
      cwd,
      mtimeMs,
      headless: false,
      named: Boolean(given),
      name: safeLabel(given || fallback) || id.slice(0, 8),
    });
  }
  return sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// Active sessions reported by conversation_summaries.db.
export function runningSessions(home = antigravityHome()) {
  const map = new Map();
  for (const [id, summary] of readSummaries(home)) {
    if (summary.busy && fs.existsSync(conversationFile(home, id))) map.set(id, { pid: 0, busy: true });
  }
  return map;
}

function transcriptForDb(file) {
  if (!file) return '';
  const id = uuidFile.exec(path.basename(file))?.[1]?.toLowerCase();
  if (!id) return '';
  return transcriptFile(path.dirname(path.dirname(file)), id);
}

// Model and context size as of the session's last reply, for the reply header after /switch.
export function sessionStats(file) {
  const { model, context } = inspectTranscript(transcriptForDb(file));
  return { ...(model ? { model } : {}), ...(Number.isFinite(context) ? { context } : {}) };
}

// Last prompt and reply, used when the model-written recap is unavailable.
export function sessionDigest(file, max = 240) {
  const { lastPrompt = '', lastReply = '' } = inspectTranscript(transcriptForDb(file));
  return { prompt: clip(lastPrompt, max), reply: clip(lastReply, max) };
}

export function promptName(home, id) {
  const facts = inspectTranscript(transcriptFile(home, id));
  return safeLabel((facts.firstPrompt || '').split('\n')[0], 30);
}

// Condensed transcript excerpt for generating a non-mutating /switch recap.
export function transcriptExcerpt(home, id, maxChars = 12_000) {
  const { entries = [] } = inspectTranscript(transcriptFile(home, id));
  if (!entries.length) return '';
  const chunks = [];
  let total = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const item = entries[i];
    const prefix = item.role === 'user' ? '用户：' : item.role === 'checkpoint' ? '[历史压缩摘要]\n' : '助手：';
    const piece = `${prefix}${clip(item.text, 2000)}`;
    if (total + piece.length > maxChars && chunks.length) break;
    chunks.unshift(piece);
    total += piece.length + 2;
  }
  return chunks.join('\n\n');
}

// Moves a deleted session's database, WAL files and brain directory into the trash with restore.json.
export function trashSession(session, trashRoot) {
  const home = path.dirname(path.dirname(session.file));
  const id = session.id;
  const items = [session.file, `${session.file}-wal`, `${session.file}-shm`, brainDir(home, id)];
  const moved = trashFiles(session, items, trashRoot);
  transcriptCache.delete(transcriptFile(home, id));
  return moved;
}

// Removes throwaway conversations created by recap or model-check so they do not clutter /sessions.
// Only a well-formed conversation ID (taken from the CLI's output) is ever turned into paths to delete.
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function cleanupTempConversation(home, id) {
  if (!CONVERSATION_ID.test(String(id || ''))) return;
  const file = conversationFile(home, id);
  for (const target of [file, `${file}-wal`, `${file}-shm`, brainDir(home, id)]) {
    try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
  transcriptCache.delete(transcriptFile(home, id));
}
