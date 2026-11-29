// Agent adapter: local Antigravity CLI (`agy`). Implements the agent interface in core/README.md,
// plus modes (/mode), models (/model), efforts (/effort), usage (/usage), compact (/compact),
// rename (/rename) and sessions (/sessions, /switch, /delete).
import fs from 'node:fs';
import path from 'node:path';
import { runCliTurn, runCliQuery, runCliEvents } from '../core/cli-turn.mjs';
import { needsSession } from '../core/selftest.mjs';
import { filterSessions, pickSession, timeAgo, formatSessionList } from '../core/session-list.mjs';
import { permissionModes, permissionMode, findPermissionMode, findModel, effortLevels, findEffort,
  turnArgs, turnInput, recapArgs, recapInput, usageArgs, compactArgs, modelCheckArgs,
  createEventParser, parseEvent, parseUsageEvent, createCompactParser, modelVerdict } from './cli.mjs';
import { agyHome, conversationFile, listSessions, runningSessions, sessionDigest, sessionStats,
  promptName, transcriptExcerpt, trashSession, cleanupTempConversation } from './sessions.mjs';

export { turnArgs, turnInput, parseEvent, effortLevels, permissionModes };
export const requiredBins = config => [config.agyBin];

export function createAgent(config, { env, runtime }) {
  const displayName = 'Antigravity';
  const home = agyHome(env);
  // Names given through the bridge (agy print mode does not expose `/rename`).
  const namesFile = path.join(runtime, 'agy-names.json');
  const names = () => { try { return JSON.parse(fs.readFileSync(namesFile, 'utf8')); } catch { return {}; } };
  function saveName(id, name) {
    const temp = `${namesFile}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ ...names(), [id]: name }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temp, namesFile);
  }

  return {
    id: 'agy',
    displayName,
    instructionsName: 'AGENTS.md',
    capabilities: { images: true, files: true },
    runTurn({ sessionId, cwd, text, images = [], files = [], outbox, instructionsFile, mode, model, effort, timeoutMs, onSession, onStats }) {
      const args = turnArgs(config, sessionId, { images, mode, model, effort, files, cwd, outbox });
      const input = turnInput(text, images, instructionsFile);
      return runCliTurn({
        bin: config.agyBin,
        args,
        input,
        cwd: cwd || config.workspace,
        env,
        parse: createEventParser(id => sessionStats(conversationFile(home, String(id).toLowerCase()))),
        timeoutMs,
        agentName: displayName,
        onSession,
        onStats,
      });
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
      resolve: override => override || config.agyModel,
      find: findModel,
      hint: '写 agy models 列出的模型名，如 gemini-3.8-flash-low',
      check: async (model, { timeoutMs } = {}) => {
        const outcome = await runCliEvents({
          bin: config.agyBin,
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
      resolve: override => override || config.agyEffort,
      find: findEffort,
    },
    selfTest: {
      model: 'gemini-3.8-flash-low',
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
    usage: () => runCliQuery({ bin: config.agyBin, args: usageArgs(), input: '', cwd: config.workspace, env, parse: parseUsageEvent }),
    usageLabel: '查看 Antigravity 模型配额和重置时间',
    compact: ({ sessionId, cwd, instructions, timeoutMs, onStats }) => runCliTurn({
      bin: config.agyBin,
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
      list: ({ exclude }) => listSessions({ home, exclude, names: names() }),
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
          bin: config.agyBin,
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
