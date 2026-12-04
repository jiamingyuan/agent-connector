// Agent adapter: local Antigravity CLI (the `agy` command). Implements the agent interface in core/README.md,
// plus modes (/mode), models (/model), efforts (/effort), usage (/usage), compact (/compact),
// rename (/rename) and sessions (/sessions, /switch, /delete).
import fs from 'node:fs';
import path from 'node:path';
import { runCliTurn, runCliQuery, runCliEvents } from '../core/cli-turn.mjs';
import { needsSession } from '../core/selftest.mjs';
import { filterSessions, pickSession, timeAgo, formatSessionList } from '../core/session-list.mjs';
import { permissionModes, permissionMode, findPermissionMode, findModel, effortLevels, findEffort,
  turnArgs, turnInput, recapArgs, recapInput, usageArgs, compactArgs, modelCheckArgs,
  createEventParser, parseEvent, parseUsageEvent, usageGroups, quotaFor, createCompactParser, modelVerdict, setting } from './cli.mjs';
import { antigravityHome, conversationFile, listSessions, runningSessions, sessionDigest, sessionStats,
  promptName, transcriptExcerpt, trashSession, cleanupTempConversation } from './sessions.mjs';

export { turnArgs, turnInput, parseEvent, effortLevels, permissionModes };
export const requiredBins = config => [setting(config, 'Bin')];

export function createAgent(config, { env, runtime }) {
  const displayName = 'Antigravity';
  const home = antigravityHome(env);
  const bin = setting(config, 'Bin');
  // Names given through the bridge (agy print mode does not expose `/rename`). The first version
  // kept them in agy-names.json; that file is taken over once.
  const namesFile = path.join(runtime, 'antigravity-names.json');
  const formerNames = path.join(runtime, 'agy-names.json');
  try { if (!fs.existsSync(namesFile) && fs.existsSync(formerNames)) fs.renameSync(formerNames, namesFile); } catch { /* read-only runtime */ }
  const names = () => { try { return JSON.parse(fs.readFileSync(namesFile, 'utf8')); } catch { return {}; } };
  function saveName(id, name) {
    const temp = `${namesFile}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ ...names(), [id]: name }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temp, namesFile);
  }

  // Plan limits for the reply card. `agy -p /usage` answers locally without a model call (about 5 s),
  // so each turn starts one as it starts; turns that start within 20 s of each other share one.
  let usage = { at: 0, groups: null, pending: null };
  function currentUsage() {
    if (usage.pending) return usage.pending;
    if (usage.groups && Date.now() - usage.at < 20_000) return Promise.resolve(usage.groups);
    const pending = runCliEvents({ bin, args: usageArgs(), input: '', cwd: config.workspace, env, timeoutMs: 30_000 })
      .then(({ events }) => usageGroups(events), () => null)
      .then(groups => {
        usage = groups ? { at: Date.now(), groups, pending: null } : { ...usage, pending: null };
        return groups;
      });
    usage = { ...usage, pending };
    return pending;
  }

  return {
    id: 'antigravity',
    // What it was called before; the hub carries over what it kept under that name.
    formerIds: ['agy'],
    displayName,
    instructionsName: 'AGENTS.md',
    capabilities: { images: true, files: true },
    runTurn({ sessionId, cwd, text, images = [], files = [], outbox, instructionsFile, mode, model, effort, timeoutMs, onSession, onStats }) {
      const args = turnArgs(config, sessionId, { images, mode, model, effort, files, cwd, outbox });
      const input = turnInput(text, images, instructionsFile);
      let reported;
      const turn = runCliTurn({
        bin,
        args,
        input,
        cwd: cwd || config.workspace,
        env,
        parse: createEventParser(id => sessionStats(conversationFile(home, String(id).toLowerCase()))),
        timeoutMs,
        agentName: displayName,
        onSession,
        onStats: onStats && (stats => { if (stats.model) reported = stats.model; onStats(stats); }),
      });
      if (!onStats) return turn;
      // The card shows the limits, as the turn starts, of the group this turn's model draws on. A
      // turn that answers before the query is done waits for it up to 3 s.
      let open = true;
      const limits = currentUsage().then(groups => {
        const quota = quotaFor(groups, model || setting(config, 'Model') || reported);
        if (quota && open) onStats({ quota });
      });
      const result = turn.result.then(async answer => {
        if (answer != null) {
          let timer;
          await Promise.race([limits, new Promise(resolve => { timer = setTimeout(resolve, 3000); })]);
          clearTimeout(timer);
        }
        open = false;
        return answer;
      }, error => { open = false; throw error; });
      return { ...turn, result };
    },
    modes: {
      descriptions: permissionModes,
      resolve: override => permissionMode(config, override),
      find: findPermissionMode,
      privateOnly: ['bypassPermissions'],
      hint: '可简写为 accept、auto、plan、bypass',
    },
    models: {
      descriptions: {},
      resolve: override => override || setting(config, 'Model'),
      find: findModel,
      hint: '写 agy models 列出的模型名，如 gemini-4-neon-high',
      check: async (model, { timeoutMs } = {}) => {
        const outcome = await runCliEvents({
          bin,
          args: modelCheckArgs(model),
          input: '',
          cwd: config.workspace,
          env,
          timeoutMs,
        });
        const verdict = modelVerdict(outcome);
        if (verdict.conversationId) cleanupTempConversation(home, verdict.conversationId);
        return { ok: verdict.ok, ...(verdict.reason ? { reason: verdict.reason } : {}) };
      },
    },
    efforts: {
      descriptions: effortLevels,
      resolve: override => override || setting(config, 'Effort'),
      find: findEffort,
    },
    selfTest: {
      model: 'gemini-4-neon-low',
      effort: 'low',
      checks: [
        { id: 'record', title: '读取 Antigravity 的会话记录', when: needsSession, run(context) {
          const file = conversationFile(home, context.session.id);
          if (!fs.existsSync(file)) throw new Error('在 Antigravity 的会话目录里找不到测试会话的记录');
          const stats = sessionStats(file);
          return [stats.model, Number.isFinite(stats.context) && `context ${stats.context}`].filter(Boolean).join('，');
        } },
      ],
    },
    usage: () => runCliQuery({ bin, args: usageArgs(), input: '', cwd: config.workspace, env, parse: parseUsageEvent }),
    usageLabel: '查看 Antigravity 模型配额和重置时间',
    compact: ({ sessionId, cwd, instructions, timeoutMs, onStats }) => runCliTurn({
      bin,
      args: compactArgs(sessionId, instructions),
      input: '',
      cwd: cwd || config.workspace,
      env,
      parse: createCompactParser(),
      timeoutMs,
      agentName: displayName,
      onStats,
    }),
    rename({ sessionId, name }) {
      const result = (async () => {
        const id = String(sessionId).toLowerCase();
        const final = String(name || '').trim() || names()[id] || promptName(home, id) || id.slice(0, 8);
        saveName(id, final);
        return final;
      })();
      return { cancel() {}, result };
    },
    sessions: {
      list: ({ exclude }) => listSessions({ home, exclude, names: names(), workspace: config.workspace }),
      filter: filterSessions,
      pick: pickSession,
      running: () => runningSessions(home),
      digest: sessionDigest,
      stats: sessionStats,
      format: (shown, options) => formatSessionList(shown, { ...options, scripted: 'agy -p' }),
      ago: timeAgo,
      resumeHint: id => `agy --resume ${id}`,
      trash: trashSession,
      // Summarizes the transcript excerpt in a throwaway plan-mode session and removes that
      // throwaway session afterwards, so the original session record is never modified.
      recap({ sessionId, cwd, timeoutMs }) {
        const excerpt = transcriptExcerpt(home, String(sessionId).toLowerCase());
        if (!excerpt) return { cancel() {}, result: Promise.reject(new Error('找不到该会话的对话记录')) };
        let tempId;
        const job = runCliTurn({
          bin,
          args: recapArgs(config),
          input: recapInput(excerpt),
          cwd: cwd || config.workspace,
          env,
          parse: createEventParser(),
          timeoutMs,
          agentName: displayName,
          onSession: id => { tempId = id; },
        });
        return {
          cancel: () => job.cancel(),
          result: job.result.finally(() => cleanupTempConversation(home, tempId)),
        };
      },
    },
  };
}
