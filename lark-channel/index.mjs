// Channel adapter: Feishu / Lark through the official lark-cli. Implements the channel interface in
// core/README.md: receives im.message.receive_v1 events, filters them, hands normalized messages to
// the hub and sends the hub's replies back as the bot.
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { start as startProgram, stop as stopProgram } from '../core/process.mjs';
import { eventDecision, messageText, replyArgs, fileReplyArgs, cardReplyArgs } from './protocol.mjs';
import { buildCard, fallbackText } from './card.mjs';
import { withStaging } from './download.mjs';
import { prepareQuote } from './quote.mjs';
import { prepareImages } from './images.mjs';
import { prepareFiles, maxFileBytes } from './files.mjs';
import { uploadToDrive, grantAccess } from './drive.mjs';

export const requiredBins = config => [config.larkBin];

// Lark errors that can never succeed on retry (230011: the original message was withdrawn).
// 230011: the message was recalled; 230055: the uploaded file's type does not fit the message type.
const PERMANENT_REPLY_ERRORS = new Set([230011, 230055]);
// lark-cli uploads .mp4 and .opus given to --file as a video and a voice file (file types mp4 and
// opus), which Feishu then refuses in a file message (230055, seen 2026-12-07 with lark-cli 1.0.99).
// Those are uploaded as plain files first and sent by their key.
const MEDIA_UPLOADS = /\.(mp4|opus)$/i;
// lark-cli answers with one JSON document, on stdout when it succeeds and on stderr when it fails,
// where progress lines such as "uploading file: …" may come before it.
function larkResult(stdout, stderr) {
  for (const text of [stdout, stderr]) {
    const at = text.search(/^\{/m);
    if (at < 0) continue;
    try { return JSON.parse(text.slice(at)); } catch { /* not this one */ }
  }
  return undefined;
}
// Feishu's chat upload limit is 30 MB; larger files (up to 1 GiB) go through Drive and are sent as a link.
const CHAT_FILE_BYTES = 30 * 1024 * 1024;
// Images an answer shows in its card or post (Feishu takes message images up to 10 MB).
const ANSWER_IMAGES = { maxBytes: 10 * 1024 * 1024, count: 9 };
const DRIVE_FILE_BYTES = 1024 * 1024 * 1024;
// What a tenant lets into Drive per file is set per tenant: up to 1 GiB, and possibly far less (the
// tenant this runs on, measured 2026-11-26: exactly 20 MiB, for the bot and for users alike, error
// 1061043 above it). driveMaxMB says what the tenant allows. At 30 MB or less the Drive link can never
// help, so files over 30 MB are refused up front and the agent is told to keep its files within 30 MB.
export function driveLimitBytes(config) {
  const mb = Number(config.driveMaxMB);
  return Number.isFinite(mb) && mb > 0 ? Math.min(Math.round(mb * 1024 * 1024), DRIVE_FILE_BYTES) : DRIVE_FILE_BYTES;
}
// Said whenever a file stays on this machine because it is too large.
export const SHRINK_HINT = '可以让我把它压缩到 30 MB 以内再发（例如压缩 PPT、Word 里的图片），或拆成几个文件';
// Folders become 'file' so the user is told to zip them instead of getting a generic refusal.
const KINDS = { text: 'text', post: 'rich', image: 'image', file: 'file', folder: 'file' };

export const formatNote = '[飞书回复格式]\n除非用户本轮另有格式要求：先给结论，短段落之间留空行；简短问题直接回答，不套报告模板。可使用少量加粗、简洁列表、命名链接和带语言标签的代码块；避免多层标题、嵌套列表、长段工具日志和满屏加粗。用户要求文档时，把详细正文写入文档，聊天只给简短结论和文档链接。';

// An answer's references to its images, ![alt](name) or the full path, point at the uploaded ones; one
// that could not be uploaded becomes its description in brackets.
export function linkImages(text, images, keys) {
  let out = String(text || '');
  for (const image of images) {
    for (const ref of [image.path, image.name]) {
      out = out.replace(new RegExp(`!\\[([^\\]\\n]*)\\]\\(${ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`, 'g'),
        (_, alt) => (keys[image.name] ? `![${alt}](${keys[image.name]})` : `[图片${alt ? `：${alt}` : `「${image.name}」`}]`));
    }
  }
  return out;
}

// The hub's channel-neutral view of one Lark message; raw keeps the event for Lark-only work.
// `thread`: for a message in a thread (topic), the ID of the message the thread hangs on. A quoted
// reply outside a thread also has a root_id but no thread_id, so it is not a thread message.
// `quote`: for a reply that quotes an earlier message outside a thread, that message's ID.
const MESSAGE_ID = /^om_[A-Za-z0-9_-]+$/;
export function normalize(event, config) {
  const quoted = !event.thread_id && [event.parent_id, event.root_id].find(id => MESSAGE_ID.test(id || ''));
  return { id: event.message_id, chatId: event.chat_id, chatType: event.chat_type === 'p2p' ? 'private' : 'group',
    userId: event.sender_id, kind: KINDS[event.message_type] || 'other', text: messageText(event, config),
    ...(event.thread_id && MESSAGE_ID.test(event.root_id || '') ? { thread: event.root_id } : {}),
    ...(quoted ? { quote: quoted } : {}), raw: event };
}

// The reaction that says a message is being handled: a loudspeaker for a message passed on to
// another session (/to), a salute for everything else, the messages in a /to thread included.
export const ackEmoji = purpose => (purpose === 'to' ? 'Loudspeaker' : 'SaluteFace');

export function createChannel(config, { root, env, log, fileLinks }) {
  // Files over 30 MB: Drive when the tenant takes them there, else (or when Drive refuses) a download
  // link served by the bridge (core/file-links.mjs), when config.fileLinks is set.
  const driveBytes = driveLimitBytes(config) > CHAT_FILE_BYTES ? driveLimitBytes(config) : 0;
  const linkBytes = Math.max(driveBytes, fileLinks?.maxBytes || 0);
  const larkArgs = ['--profile', config.profile];
  let listener, stopped = false, restartTimer, retries = 0;

  function runLark(args, timeoutMs = 40_000, cwd = root) {
    return new Promise((resolve, reject) => {
      const child = startProgram(config.larkBin, [...larkArgs, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      const timer = setTimeout(() => stopProgram(child), timeoutMs);
      child.stdout.on('data', d => { stdout = (stdout + d).slice(-100_000); });
      child.stderr.on('data', d => { stderr = (stderr + d).slice(-20_000); });
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', code => {
        clearTimeout(timer);
        const result = larkResult(stdout, stderr);
        if (code === 0 && result?.ok === true) return resolve(result.data);
        const error = new Error(`Lark call failed (${result?.error?.subtype || code})`);
        error.detail = result?.error;
        error.channel = true;
        reject(error);
      });
    });
  }

  // lark-cli uploads only cwd-relative files and refuses anything under /root, so the file is copied
  // into a private staging dir under the system temp dir and sent from there.
  // A download link from the bridge's own file server; kept on the entry, so a retry sends the same link.
  async function sendLink(entry) {
    if (!entry.download) {
      const { url, days } = fileLinks.share(entry.file, entry.name);
      entry.download = { url, days };
    }
    const size = (fs.statSync(entry.file).size / 1024 / 1024).toFixed(1);
    return runLark(replyArgs({ ...entry, format: 'text', text: `「${entry.name}」（${size} MB）超过 30 MB，已生成下载链接，${entry.download.days} 天内有效：${entry.download.url}` }));
  }
  async function sendFile(entry) {
    if (!fs.existsSync(entry.file)) throw Object.assign(new Error('file to send is gone'), { permanent: true });
    const bytes = fs.statSync(entry.file).size;
    if (bytes > CHAT_FILE_BYTES) {
      const viaLink = fileLinks && bytes <= fileLinks.maxBytes;
      if (entry.download || !(driveBytes && bytes <= driveBytes)) {
        if (viaLink) return sendLink(entry);
        await runLark(replyArgs({ ...entry, format: 'text', text: `「${entry.name}」超过 30 MB，发不出去（飞书聊天最多 30 MB${driveBytes ? '' : '，这个租户的云空间也放不下'}）。${SHRINK_HINT}。文件留在本机：${entry.file}` }));
        throw Object.assign(new Error('file too large to send'), { permanent: true });
      }
      // Progress is kept on the entry, so a retry does not upload the file again.
      try {
        if (!entry.link) Object.assign(entry, await uploadToDrive(runLark, entry.file)).link = entry.url;
        if (entry.userId && !entry.granted) { await grantAccess(runLark, entry.token, entry.userId); entry.granted = true; }
      } catch (error) {
        // Missing app scopes, or a file over the tenant's Drive size limit (1061043; 20 MB on the
        // tenant tested 2026-11-07), will not fix themselves: say so once and keep the file here.
        const reason = error.detail?.type === 'authorization' ? `机器人缺少权限（${error.detail.message || error.detail.subtype}）`
          : error.detail?.code === 1061043 ? '飞书云空间拒绝了这个大小的文件（超出租户的单文件上传上限）' : null;
        if (!reason) throw error;
        if (viaLink) { log('drive_refused_using_link', { code: error.detail?.code, subtype: error.detail?.subtype }); return sendLink(entry); }
        await runLark(replyArgs({ ...entry, format: 'text', text: `「${entry.name}」超过 30 MB，需要上传到飞书云空间再发链接，但${reason}。${SHRINK_HINT}。文件留在本机：${entry.file}` }));
        throw Object.assign(new Error('Drive upload refused'), { permanent: true });
      }
      return runLark(replyArgs({ ...entry, format: 'text', text: `「${entry.name}」超过 30 MB，已上传到飞书云空间：${entry.link}` }));
    }
    const name = path.basename(entry.file);
    try {
      return await uploadAndSend(entry, name);
    } catch (error) {
      // A file Feishu will not take in a file message: say so once and keep it here (no retries).
      if (error.detail?.code !== 230055) throw error;
      await runLark(replyArgs({ ...entry, format: 'text', text: `「${entry.name || name}」发不出去（飞书拒收：${error.detail.message || error.detail.code}）。文件留在本机：${entry.file}` }));
      throw Object.assign(error, { permanent: true });
    }
  }
  function uploadAndSend(entry, name) {
    return withStaging('lark-upload-', async staging => {
      if (!MEDIA_UPLOADS.test(name)) {
        fs.copyFileSync(entry.file, path.join(staging, name));
        return runLark(fileReplyArgs(entry, name), 120_000, staging);
      }
      // The key is kept on the entry, so a retry sends it without uploading the file again.
      if (!entry.fileKey) {
        fs.copyFileSync(entry.file, path.join(staging, name));
        const uploaded = await runLark(['im', 'files', 'create', '--as', 'bot',
          '--data', JSON.stringify({ file_type: 'stream', file_name: name }), '--file', `file=${name}`], 120_000, staging);
        if (!uploaded?.file_key) throw new Error('the file upload returned no file key');
        entry.fileKey = uploaded.file_key;
      }
      return runLark(fileReplyArgs(entry, entry.fileKey), 40_000, staging);
    });
  }

  // Images an answer shows go up once (their keys are kept on the entry, so a retry does not upload
  // them again). One Feishu will not take is left out rather than holding the answer back.
  async function answerImageKeys(entry) {
    entry.imageKeys ||= {};
    for (const image of entry.images || []) {
      if (image.name in entry.imageKeys || !fs.existsSync(image.path)) continue;
      try {
        entry.imageKeys[image.name] = await withStaging('lark-image-', async staging => {
          const name = `image${path.extname(image.name).toLowerCase()}`;
          fs.copyFileSync(image.path, path.join(staging, name));
          const data = await runLark(['im', 'images', 'create', '--as', 'bot', '--data', JSON.stringify({ image_type: 'message' }), '--file', `image=${name}`], 60_000, staging);
          if (!data?.image_key) throw new Error('the image upload returned no image key');
          return data.image_key;
        });
      } catch (error) {
        if (error.detail?.type !== 'api') throw error;
        log('image_left_out', { messageId: entry.messageId, code: error.detail.code });
        entry.imageKeys[image.name] = '';
      }
    }
    return entry.imageKeys;
  }
  // The entry's text with its images: references linked, the others (append) listed for the end.
  async function withImages(entry) {
    if (!entry.images?.length) return { text: entry.text, appended: [] };
    const keys = await answerImageKeys(entry);
    return { text: linkImages(entry.text, entry.images, keys), appended: entry.images.filter(image => image.append && keys[image.name]).map(image => keys[image.name]) };
  }
  const withAppended = (text, keys) => (keys.length ? `${text}\n\n${keys.map(key => `![图片](${key})`).join('\n')}` : text);

  // A card Feishu refuses (malformed or too large) goes out once more as the Markdown post it replaces.
  async function sendCard(entry, { strict = false } = {}) {
    const { text, appended } = await withImages(entry);
    try { return await runLark(cardReplyArgs(entry, buildCard(text, entry.card, appended))); }
    catch (error) {
      if (strict || !error.channel || error.detail?.type === 'network') throw error;
      log('card_rejected', { messageId: entry.messageId, code: error.detail?.code, subtype: error.detail?.subtype });
      return runLark(replyArgs({ ...entry, format: 'markdown', text: withAppended(fallbackText(text, entry.card), appended), key: `${entry.key.slice(0, 36)}post` }));
    }
  }
  async function sendPost(entry) {
    const { text, appended } = await withImages(entry);
    return runLark(replyArgs({ ...entry, text: withAppended(text, appended) }));
  }

  function start(handlers) {
    if (stopped) return;
    listener = startProgram(config.larkBin, [...larkArgs, 'event', 'consume', 'im.message.receive_v1', '--as', 'bot'], {
      cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    // Keep this stdin pipe open: lark-cli intentionally exits on stdin EOF.
    listener.stdin.on('error', () => {});
    let sawReady = false;
    const startupTimer = setTimeout(() => { log('listener_ready_timeout'); stopProgram(listener); }, 60_000);
    createInterface({ input: listener.stdout }).on('line', line => {
      let event;
      try { event = JSON.parse(line); } catch (e) { log('event_parse_error', { type: e.name }); return; }
      const reason = eventDecision(event, config);
      if (reason) { log('event_ignored', { reason, messageId: event.message_id, chatType: event.chat_type }); return; }
      handlers.message(normalize(event, config));
    });
    createInterface({ input: listener.stderr }).on('line', line => {
      if (line.includes('[event] ready event_key=im.message.receive_v1')) {
        clearTimeout(startupTimer); sawReady = true; retries = 0; log('listener_ready');
        handlers.ready();
      } else if (line.startsWith('{')) {
        try { const error = JSON.parse(line).error; if (error) log('listener_error', { type: error.type, subtype: error.subtype, message: error.message }); } catch { /* non-JSON diagnostics */ }
      } else if (/WARN|ERROR|exited|drop/i.test(line)) log('listener_diagnostic', { message: line.slice(0, 500) });
    });
    listener.on('error', error => log('listener_spawn_error', { type: error.code }));
    listener.on('close', code => {
      clearTimeout(startupTimer); log('listener_closed', { code, sawReady });
      handlers.closed();
      if (!stopped) restartTimer = setTimeout(() => start(handlers), Math.min(60_000, 2000 * 2 ** Math.min(retries++, 5)));
    });
  }

  return {
    id: 'lark',
    displayName: '飞书',
    richText: config.replyFormat === 'markdown' || config.replyFormat === 'card',
    cards: config.replyFormat === 'card',
    // Replies can open a thread on the message they answer (entry.inThread), and messages in a thread carry `thread`.
    threads: true,
    formatNote,
    start,
    stop() { stopped = true; clearTimeout(restartTimer); listener?.stdin.end(); stopProgram(listener); },
    // `strict` (used by the connection test): a refused card is an error instead of falling back to a post.
    send: (entry, options) => (entry.file ? sendFile(entry) : entry.card ? sendCard(entry, options) : entry.images?.length ? sendPost(entry) : runLark(replyArgs(entry))),
    isPermanentSendError: error => error.permanent === true || PERMANENT_REPLY_ERRORS.has(error.detail?.code),
    // Up to 30 MB as a file reply (Feishu's limit, no empty files); larger ones as a Drive link when the tenant's Drive takes them.
    fileReplies: { maxBytes: CHAT_FILE_BYTES, ...(linkBytes > CHAT_FILE_BYTES ? { linkMaxBytes: linkBytes } : {}),
      // Cards and posts show image files from the outbox in the answer itself.
      ...(['card', 'markdown'].includes(config.replyFormat) ? { images: ANSWER_IMAGES } : {}) },
    // A failed reaction is only logged, unless `strict` asks for the error (the connection test does).
    acknowledge: (message, { strict = false, purpose } = {}) => runLark(['im', 'reactions', 'create', '--as', 'bot',
      '--params', JSON.stringify({ message_id: message.id }),
      '--data', JSON.stringify({ reaction_type: { emoji_type: ackEmoji(purpose) } })], 10_000)
      .then(() => log('ack_reaction_added', { messageId: message.id, emojiType: ackEmoji(purpose) }))
      .catch(error => { log('ack_reaction_failed', { messageId: message.id, type: error.detail?.subtype || error.name }); if (strict) throw error; }),
    // lark-cli has no event for withdrawn messages, so the hub asks while a message is in flight.
    // Only the flag is read (--jq), never the message text.
    isRecalled: message => runLark(['api', 'GET', `/open-apis/im/v1/messages/${message.id}`, '--as', 'bot',
      '--jq', '{ok, error, data: {deleted: .data.items[0].deleted}}'], 10_000).then(data => data?.deleted === true),
    attachments: message => prepareImages(message.raw, config, runLark),
    files: message => prepareFiles(message.raw, config, runLark),
    quote: (message, options) => prepareQuote(message.quote, config, runLark, options),
    incomingFileBytes: maxFileBytes(config),
    // Connection test (/test): what only this channel knows how to check.
    selfTest: {
      checks: [
        { id: 'fetch', title: '按 ID 读取消息（事件里缺图片或文件信息时用）', async run(context) {
          const data = await runLark(['im', '+messages-mget', '--as', 'bot', '--message-ids', context.message.id, '--no-reactions']);
          if (!data?.messages?.some(item => item.message_id === context.message.id)) throw new Error('读回的结果里没有这条消息');
        } },
        // Uploads a real 31 MB file to the bot's Drive space and leaves it there, so only on request.
        // Shares a small file and downloads it through the public address, as the person would.
        { id: 'link', title: '超过 30 MB 的文件发下载链接', when: () => (fileLinks ? undefined : '没有配置 fileLinks'), async run(context) {
          const file = path.join(context.scratch, '接入测试-链接.txt');
          const text = `接入测试 ${Date.now()}`;
          fs.writeFileSync(file, text);
          const { url } = fileLinks.share(file, '接入测试-链接.txt');
          const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
          if (response.status !== 200 || await response.text() !== text) throw new Error(`经公网地址取回失败（HTTP ${response.status}）`);
          return `经 ${new URL(url).host} 取回成功`;
        } },
        { id: 'drive', title: '超过 30 MB 的文件经云空间发回', manual: true, timeoutMs: 15 * 60_000,
          when: () => (driveBytes ? undefined : '这个租户的云空间放不下超过 30 MB 的文件（driveMaxMB）'), async run(context) {
          const file = path.join(context.scratch, '接入测试-大文件.bin');
          fs.writeFileSync(file, ''); fs.truncateSync(file, CHAT_FILE_BYTES + 1024 * 1024);
          await sendFile(context.entry('drive', { file, name: '接入测试-大文件.bin', userId: context.message.userId }));
          return '已上传并发出链接；这个文件留在机器人的云空间里';
        } },
      ],
    },
  };
}
