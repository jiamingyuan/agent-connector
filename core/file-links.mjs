// Download links for files too large to send in the chat. The Feishu tenant this runs on takes at
// most 30 MB per chat file and 20 MiB per Drive file, so larger files are served by the bridge
// itself: on a private address (config.fileLinks.listen) that a reverse proxy such as a Cloudflare
// tunnel puts on the internet (config.fileLinks.baseUrl), at an unguessable path that expires.
// Only files an agent saved to a turn's outbox are ever shared, one link per file.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';

const DAY = 86_400_000;
const TOKEN = /^[A-Za-z0-9_-]{32}$/;

// "172.18.0.1:8799" -> { host, port }
export function parseListen(value) {
  const match = /^(.+):(\d{1,5})$/.exec(String(value || ''));
  if (!match || Number(match[2]) > 65535) throw new Error('fileLinks.listen must be "host:port"');
  return { host: match[1].replace(/^\[|\]$/g, ''), port: Number(match[2]) };
}

export function createFileLinks({ baseUrl, listen, days = 7, maxMB = 2048, dir, log = () => {}, now = Date.now }) {
  if (!/^https?:\/\/[^/]+/.test(String(baseUrl || ''))) throw new Error('fileLinks.baseUrl must be an http(s) URL');
  const { host, port } = parseListen(listen);
  const base = String(baseUrl).replace(/\/+$/, '');
  const maxBytes = Math.round(Number(maxMB) * 1024 * 1024);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const metaOf = token => { try { return JSON.parse(fs.readFileSync(path.join(dir, token, 'meta.json'), 'utf8')); } catch { return null; } };
  // Expired links (and anything unreadable) are removed on start and every hour.
  function sweep() {
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch { return; }
    for (const token of entries) {
      const meta = metaOf(token);
      if (!meta || !(meta.expiresAt > now())) fs.rmSync(path.join(dir, token), { recursive: true, force: true });
    }
  }
  // A hard link when the file is on the same disk (no copy; the outbox file is deleted after sending).
  function share(file, name = path.basename(file)) {
    const size = fs.statSync(file).size;
    if (size > maxBytes) throw Object.assign(new Error('file is larger than fileLinks.maxMB'), { permanent: true });
    const token = crypto.randomBytes(24).toString('base64url');
    const folder = path.join(dir, token);
    fs.mkdirSync(folder, { mode: 0o700 });
    const target = path.join(folder, 'file');
    try { fs.linkSync(file, target); } catch { fs.copyFileSync(file, target); }
    const shown = String(name).replace(/[\\/\0\r\n]/g, '_') || 'file';
    const expiresAt = now() + days * DAY;
    fs.writeFileSync(path.join(folder, 'meta.json'), JSON.stringify({ name: shown, size, expiresAt }), { mode: 0o600 });
    return { url: `${base}/${token}/${encodeURIComponent(shown)}`, expiresAt, days };
  }
  const server = http.createServer((req, res) => {
    const refuse = (code, text) => { res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end(`${text}\n`); };
    if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(405, 'method not allowed');
    let token;
    try { token = new URL(req.url, 'http://link').pathname.split('/')[1]; } catch { return refuse(404, 'not found'); }
    const meta = TOKEN.test(token || '') ? metaOf(token) : null;
    if (!meta || !(meta.expiresAt > now())) return refuse(404, '链接不存在或已过期 / link not found or expired');
    const file = path.join(dir, token, 'file');
    let stat;
    try { stat = fs.statSync(file); } catch { return refuse(404, '链接不存在或已过期 / link not found or expired'); }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': stat.size,
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
      'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
    log('file_link_download', { size: stat.size });
  });
  server.on('error', error => log('file_links_error', { type: error.code || error.name }));
  let timer;
  return {
    maxBytes, days,
    share,
    start() {
      sweep();
      server.listen(port, host, () => log('file_links_ready', { listen: `${host}:${server.address().port}` }));
      timer = setInterval(sweep, 3_600_000);
      timer.unref();
    },
    stop() { clearInterval(timer); server.close(); },
    address: () => server.address(),
  };
}
