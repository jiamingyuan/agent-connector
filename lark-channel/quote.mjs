// The message a reply quotes ("reply to" in Feishu), so the agent knows what "this" refers to: who
// sent it, its text, and its images and files, downloaded like those of an incoming message.
import { prepareImages } from './images.mjs';
import { prepareFiles } from './files.mjs';

const QUOTE_TEXT_CHARS = 8_000;
const unescapeXml = text => text.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// lark-cli renders a message as readable text: cards as <card title="…">…</card>, files as
// <file key="…" name="…"/>, images as ![Image](img_…) or [Image: img_…]. A card the bridge sent starts
// with its own header (session, mode, model, plan limits) up to a --- line; only the answer is kept.
export function quotedText(content) {
  let text = typeof content === 'string' ? content : JSON.stringify(content ?? '');
  if (/^<card\b[^>]*>/.test(text)) {
    text = text.replace(/^<card\b[^>]*>\n?/, '').replace(/\n?<\/card>\s*$/, '');
    const lines = text.split('\n');
    const rule = lines.findIndex(line => line.trim() === '---');
    if (rule >= 0 && rule <= 6) text = lines.slice(rule + 1).join('\n');
  }
  text = text.replace(/<file\s+key="[^"]*"(?:\s+name="([^"]*)")?[^>]*>/g, (_, name) => `[文件：${unescapeXml(name || '')}]`)
    .replace(/!\[[^\]\n]*\]\(img_[A-Za-z0-9_-]+\)/g, '[图片]')
    .replace(/\[Image:\s*img_[A-Za-z0-9_-]+\s*\]/gi, '[图片]')
    .trim();
  return text.length > QUOTE_TEXT_CHARS ? `${text.slice(0, QUOTE_TEXT_CHARS)}…（后面省略）` : text;
}

// Resolves { from, kind, text, images, files, notes }: images and files only when asked for (the
// agent takes them); what could not be fetched is said in notes rather than failing the turn.
export async function prepareQuote(messageId, config, runLark, { images: wantImages = false, files: wantFiles = false } = {}) {
  const data = await runLark(['im', '+messages-mget', '--as', 'bot', '--message-ids', messageId, '--no-reactions'], 20_000);
  const quoted = data?.messages?.find(item => item.message_id === messageId);
  if (!quoted) return { from: '', text: '', images: [], files: [], notes: ['引用的消息取不到（可能已撤回，或机器人看不到）。'] };
  if (quoted.deleted) return { from: '', text: '', images: [], files: [], notes: ['引用的消息已撤回。'] };
  const sender = quoted.sender || {};
  const name = sender.name || sender.sender_i18n_names?.zh_cn || '';
  const from = sender.sender_type === 'app' ? `机器人${name ? `「${name}」` : ''}` : name ? `「${name}」` : '用户';
  const event = { message_id: quoted.message_id, message_type: quoted.msg_type, content: quoted.content };
  const notes = [];
  const pictures = wantImages ? await prepareImages(event, config, runLark).catch(error => { notes.push(`引用里的图片没能取到：${error.message}`); return []; }) : [];
  // Images past what goes with a message itself come as files, like those of an incoming message.
  const images = pictures.filter(image => image.data);
  const files = [...pictures.filter(image => !image.data).map(image => ({ path: image.path, name: image.name, size: image.size })),
    ...(wantFiles ? await prepareFiles(event, config, runLark).catch(error => { notes.push(`引用里的文件没能取到：${error.message}`); return []; }) : [])];
  return { from, kind: quoted.msg_type, text: quotedText(quoted.content), images, files, notes };
}
