// Files the agent saves in the turn's outbox are sent back after its answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runBridge, privateEvent } from './harness.mjs';

test('files saved in the outbox are sent after the answer; unsuitable ones are reported, not sent', { timeout: 30_000 }, async t => {
  const events = ['MAKE-FILES 生成报告', 'MAKE-SIX 生成六个文件', 'LIMIT-ME 再来'].map(content => ({ ...privateEvent, content }));
  const { root, replies, calls, drive } = await runBridge(t, async () => ({ events, expectReplies: 12 }));
  const [first, second, third] = [replies.filter(r => r.id === 'om_step_0'), replies.filter(r => r.id === 'om_step_1'), replies.filter(r => r.id === 'om_step_2')];
  // Answer first, then the files (over 30 MB as a Drive link), then one note about what was not sent.
  assert.deepEqual(first.map(r => r.format), ['markdown', 'text', 'file', 'markdown']);
  assert.equal(first[1].text, '「big.bin」超过 30 MB，已上传到飞书云空间：https://example.feishu.cn/file/boxcnfake');
  assert.equal(first[2].text, 'report.md');
  assert.equal(first[2].content, '# report');
  assert(path.basename(first[2].cwd).startsWith('lark-upload-') && first[2].cwd.startsWith(fs.realpathSync(os.tmpdir())));
  assert(!first[3].text.includes('big.bin'), first[3].text);
  assert.match(first[3].text, /「empty.txt」是空文件，没有发送/);
  assert.match(first[3].text, /「link」不是普通文件（文件夹或链接），没有发送/);
  // Uploaded from a private temp dir; the sender gets full access.
  const [upload, grant] = drive;
  assert.deepEqual([upload.op, upload.name, upload.size], ['upload', 'big.bin', 31 * 1024 * 1024]);
  assert(upload.cwd.startsWith(fs.realpathSync(os.tmpdir())));
  assert.deepEqual([grant.op, grant.params, grant.data, grant.yes], ['grant', { token: 'boxcnfake', type: 'file' },
    { member_type: 'openid', member_id: 'ou_owner', perm: 'full_access' }, true]);
  // At most five files per answer.
  assert.deepEqual(second.filter(r => r.format === 'file').map(r => r.text), ['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt', 'f5.txt']);
  assert.match(second.at(-1).text, /「f6.txt」超出每次最多 5 个文件/);
  assert.equal(third.length, 1);
  // The prompt names the outbox; sent files are deleted, a failed turn leaves no empty outbox behind.
  const prompt = calls.find(call => call.input.startsWith('MAKE-FILES')).input;
  assert(prompt.includes('[桥接回传文件]') && prompt.includes(path.join(root, 'outbox')) && prompt.includes('超过 30 MB 的改为发下载链接，每个最多 1024 MB，最多 5 个'));
  const outboxes = fs.readdirSync(path.join(root, 'outbox'));
  const leftovers = outboxes.map(dir => fs.readdirSync(path.join(root, 'outbox', dir)).sort());
  assert.deepEqual(leftovers.sort((a, b) => a.length - b.length), [['f6.txt'], ['empty.txt', 'link']]);
});

test('without the Drive scopes a large file is reported once and kept on this machine', { timeout: 30_000 }, async t => {
  const { replies, drive, state } = await runBridge(t, async () => ({ events: [{ ...privateEvent, content: 'MAKE-FILES 生成报告' }],
    driveDenied: true, expectReplies: 4 }));
  assert.deepEqual(replies.map(r => r.format), ['markdown', 'text', 'file', 'markdown']);
  assert.match(replies[1].text, /^「big.bin」超过 30 MB，需要上传到飞书云空间再发链接，但机器人缺少权限（missing drive:file:upload）。可以让我把它压缩到 30 MB 以内再发（例如压缩 PPT、Word 里的图片），或拆成几个文件。文件留在本机：.*big\.bin$/);
  assert.equal(fs.statSync(replies[1].text.split('文件留在本机：')[1]).size, 31 * 1024 * 1024);
  assert.deepEqual(drive, []);
  assert.deepEqual(state.outbox.filter(entry => entry.file), []);
});

test('a file over the tenant Drive size limit is reported once, not retried', { timeout: 30_000 }, async t => {
  const { replies, drive, state } = await runBridge(t, async () => ({ events: [{ ...privateEvent, content: 'MAKE-FILES 生成报告' }],
    driveDenied: 'size', expectReplies: 4 }));
  assert.deepEqual(replies.map(r => r.format), ['markdown', 'text', 'file', 'markdown']);
  assert.match(replies[1].text, /^「big.bin」超过 30 MB，需要上传到飞书云空间再发链接，但飞书云空间拒绝了这个大小的文件（超出租户的单文件上传上限）。可以让我把它压缩到 30 MB 以内再发/);
  assert.deepEqual(drive, []);
  assert.deepEqual(state.outbox.filter(entry => entry.file), []);
});

test('with a tenant Drive limit of 30 MB or less, a larger file is refused up front and the agent is told to stay within 30 MB', { timeout: 30_000 }, async t => {
  const { replies, calls, drive } = await runBridge(t, async () => ({ events: [{ ...privateEvent, content: 'MAKE-FILES 生成报告' }],
    config: { driveMaxMB: 20 }, expectReplies: 3 }));
  assert.deepEqual(replies.map(r => r.format), ['markdown', 'file', 'markdown']);
  assert.match(replies[2].text, /「big.bin」（31(\.0)? MB）超过 30 MB，没有发送，留在本机工作区的 outbox 目录。可以让我把它压缩到 30 MB 以内再发/);
  assert.deepEqual(drive, [], 'no Drive upload is tried');
  const prompt = calls.find(call => call.input.startsWith('MAKE-FILES')).input;
  assert(prompt.includes('每个最多 30 MB，超过的发不出去：PPT、Word 这类文件请先压缩里面的图片') && !prompt.includes('发下载链接'), prompt);
});

test('with fileLinks, a file over 30 MB that Drive cannot take goes out as a download link served by the bridge', { timeout: 30_000 }, async t => {
  const { root, replies, calls, drive } = await runBridge(t, async () => ({ events: [{ ...privateEvent, content: 'MAKE-FILES 生成报告' }],
    config: { driveMaxMB: 20, fileLinks: { baseUrl: 'https://files.test', listen: '127.0.0.1:0' } }, expectReplies: 4 }));
  assert.deepEqual(replies.map(r => r.format), ['markdown', 'text', 'file', 'markdown']);
  assert.match(replies[1].text, /^「big\.bin」（31\.0 MB）超过 30 MB，已生成下载链接，7 天内有效：https:\/\/files\.test\/[A-Za-z0-9_-]{32}\/big\.bin$/);
  assert.deepEqual(drive, [], 'Drive is not tried when it is too small');
  const links = fs.readdirSync(path.join(root, 'runtime/links'));
  assert.equal(links.length, 1);
  assert.equal(fs.statSync(path.join(root, 'runtime/links', links[0], 'file')).size, 31 * 1024 * 1024);
  const prompt = calls.find(call => call.input.startsWith('MAKE-FILES')).input;
  assert(prompt.includes('超过 30 MB 的改为发下载链接，每个最多 2048 MB'), prompt);
});

test('with fileLinks, a file Drive refuses for its size goes out as a download link instead', { timeout: 30_000 }, async t => {
  const { replies } = await runBridge(t, async () => ({ events: [{ ...privateEvent, content: 'MAKE-FILES 生成报告' }],
    driveDenied: 'size', config: { fileLinks: { baseUrl: 'https://files.test', listen: '127.0.0.1:0' } }, expectReplies: 4 }));
  assert.match(replies[1].text, /已生成下载链接，7 天内有效：https:\/\/files\.test\/[A-Za-z0-9_-]{32}\/big\.bin$/);
});

// An entry leaves the saved state just after its reply is recorded, so wait for the state to catch up.
async function settledOutbox(root, left = 0) {
  let outbox;
  for (const until = Date.now() + 3000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 50))) {
    outbox = JSON.parse(fs.readFileSync(path.join(root, 'runtime/state.json'), 'utf8')).outbox;
    if (outbox.length <= left) break;
  }
  return outbox;
}

test('an .mp4 goes up as a plain file and out by its key (lark-cli uploads it as a video, which Feishu refuses in a file message)', { timeout: 30_000 }, async t => {
  const { root, replies, uploads } = await runBridge(t, async () => ({ events: [{ ...privateEvent, content: 'MAKE-VIDEO 做个视频' }], expectReplies: 2 }));
  assert.deepEqual(replies.map(r => r.format), ['markdown', 'file']);
  assert.deepEqual(uploads, [{ fileType: 'stream', fileName: 'clip.mp4', content: 'fake video' }]);
  assert.deepEqual([replies[1].text, replies[1].byKey], ['file_v3_fake_clip.mp4', true]);
  assert.deepEqual(await settledOutbox(root), []);
});

test('a reply stuck for one message does not turn later answers into failures', { timeout: 30_000 }, async t => {
  const events = [{ ...privateEvent, content: 'MAKE-FLAKY 发个文件' }, { ...privateEvent, content: '第二个问题' }];
  const { root, replies } = await runBridge(t, async () => ({ events, expectReplies: 3 }));
  // The first message's file cannot go out, so its turn says sending failed, with the platform's reason
  // kept for the log; the second message gets only its answer.
  const first = replies.filter(r => r.id === 'om_step_0'), second = replies.filter(r => r.id === 'om_step_1');
  assert.equal(first.length, 2);
  assert.match(first[1].text, /消息发送失败/);
  assert.equal(second.length, 1);
  assert.match(second[0].text, /^answer in /);
  assert.doesNotMatch(second[0].text, /发送失败/);
  assert.deepEqual((await settledOutbox(root, 1)).map(entry => entry.name), ['FLAKY.bin']);
});

test('a file Feishu refuses in a file message is reported once and kept here, not retried', { timeout: 30_000 }, async t => {
  const { root, replies } = await runBridge(t, async () => ({ events: [{ ...privateEvent, content: 'MAKE-REFUSED 发个文件' }], expectReplies: 2 }));
  assert.deepEqual(replies.map(r => r.format), ['markdown', 'text']);
  assert.match(replies[1].text, /^「REFUSED.pdf」发不出去（飞书拒收：The type of file upload does not match the type of message being sent.）。文件留在本机：/);
  assert.equal(fs.readFileSync(replies[1].text.split('文件留在本机：')[1], 'utf8'), 'refused by Feishu');
  assert.deepEqual(await settledOutbox(root), []);
});

test('outbox images show in the answer card: a referenced one in the text, the others after it; other files go as files', { timeout: 30_000 }, async t => {
  const { root, replies, uploads, calls } = await runBridge(t, async () => ({ events: [{ ...privateEvent, content: 'MAKE-PICS 画几张图' }],
    config: { replyFormat: 'card' }, expectReplies: 2 }));
  const [answer, file] = replies;
  assert.equal(answer.format, 'card');
  assert.match(answer.text, /看图：!\[图一\]\(img_v3_fake_pic-a\) 结束/);
  // b.png follows the text; c.png is refused by Feishu and left out instead of holding the answer back.
  assert.deepEqual(answer.card.body.elements.filter(element => element.tag === 'img').map(element => element.img_key), ['img_v3_fake_pic-b']);
  assert.deepEqual(uploads.filter(upload => upload.fileType === 'image').map(upload => upload.content), ['pic-a', 'pic-b']);
  assert.deepEqual([file.format, file.text], ['file', 'notes.md']);
  // The agent was told; the images are gone from the outbox, not sent again as files.
  assert(calls[0].input.includes('会直接显示在回复里，默认放在回答末尾；要放在文字中间，就在回答里写 ![说明](文件名)。'));
  // A sent file is removed just after its reply is recorded, so wait for that.
  const leftOver = () => fs.readdirSync(path.join(root, 'outbox')).flatMap(dir => { try { return fs.readdirSync(path.join(root, 'outbox', dir)); } catch { return []; } });
  for (const until = Date.now() + 3000; leftOver().length && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(leftOver(), []);
});

test('in a Markdown post the images are linked and appended by key', { timeout: 30_000 }, async t => {
  const { replies } = await runBridge(t, async () => ({ events: [{ ...privateEvent, content: 'MAKE-PICS 画几张图' }], expectReplies: 2 }));
  const [answer] = replies;
  assert.equal(answer.format, 'markdown');
  assert.match(answer.text, /看图：!\[图一\]\(img_v3_fake_pic-a\) 结束\n\n!\[图片\]\(img_v3_fake_pic-b\)$/);
});

