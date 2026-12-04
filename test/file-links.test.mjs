// Download links served by the bridge itself for files too large for the chat.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileLinks, parseListen } from '../core/file-links.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a shared file is served at an unguessable link until it expires, and nothing else is', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-links-test-'));
  let clock = Date.now();
  const links = createFileLinks({ baseUrl: 'https://files.test/', listen: '127.0.0.1:0', days: 7, maxMB: 1, dir: path.join(root, 'links'), now: () => clock });
  links.start();
  t.after(() => { links.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  for (let i = 0; i < 100 && !links.address(); i++) await wait(10);
  const port = links.address().port;
  const source = path.join(root, '课件 v2.pptx');
  fs.writeFileSync(source, 'slides');
  const { url, days } = links.share(source, '课件 v2.pptx');
  assert.equal(days, 7);
  const match = /^https:\/\/files\.test\/([A-Za-z0-9_-]{32})\/(.+)$/.exec(url);
  assert(match, url);
  assert.equal(decodeURIComponent(match[2]), '课件 v2.pptx');
  fs.rmSync(source); // the outbox file goes away after sending; the link keeps its own copy
  const local = `http://127.0.0.1:${port}/${match[1]}/${match[2]}`;
  const got = await fetch(local);
  assert.equal(got.status, 200);
  assert.equal(await got.text(), 'slides');
  assert.equal(got.headers.get('content-disposition'), `attachment; filename*=UTF-8''${encodeURIComponent('课件 v2.pptx')}`);
  assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await fetch(local, { method: 'HEAD' })).headers.get('content-length'), '6');
  assert.equal((await fetch(local, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`http://127.0.0.1:${port}/${'x'.repeat(32)}/a`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/../../etc/passwd`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);
  // Too large for a link.
  fs.writeFileSync(path.join(root, 'big.bin'), Buffer.alloc(1024 * 1024 + 1));
  assert.throws(() => links.share(path.join(root, 'big.bin')), /larger than fileLinks\.maxMB/);
  // Expired: refused, and swept away on the next start.
  clock += 8 * 86_400_000;
  assert.equal((await fetch(local)).status, 404);
  links.stop();
  const again = createFileLinks({ baseUrl: 'https://files.test', listen: '127.0.0.1:0', dir: path.join(root, 'links'), now: () => clock });
  again.start();
  t.after(() => again.stop());
  assert.deepEqual(fs.readdirSync(path.join(root, 'links')), []);
});

test('listen addresses and base URLs are checked', () => {
  assert.deepEqual(parseListen('172.18.0.1:8799'), { host: '172.18.0.1', port: 8799 });
  assert.deepEqual(parseListen('[::1]:80'), { host: '::1', port: 80 });
  assert.throws(() => parseListen('8799'), /host:port/);
  assert.throws(() => createFileLinks({ baseUrl: 'files.test', listen: '127.0.0.1:0', dir: os.tmpdir() }), /baseUrl/);
});
