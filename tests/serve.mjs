// A small static server for the tests and for local previews. No dependencies.
//
// Usage:  node tests/serve.mjs [port]      (default 5174, this computer only)
//
// Use it in place of "python -m http.server": that server has no byte ranges, so a browser cannot
// jump to another place in a video, and the nodes in "How I think about AI" do nothing.

import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = Number(process.argv[2]) || 5174;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2', '.webm': 'video/webm', '.mp4': 'video/mp4',
};

function findFile(path) {
  const file = normalize(join(ROOT, path));
  if (!file.startsWith(normalize(ROOT)) || file.split(sep).includes('.git')) return null;
  for (const f of [file, join(file, 'index.html')]) {
    try {
      const s = statSync(f);
      if (s.isFile()) return { file: f, size: s.size };
    } catch { /* not there: try the next one */ }
  }
  return null;
}

createServer((req, res) => {
  let path;
  try { path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); } catch { path = null; }
  const found = path && findFile(path);
  if (!found) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  const { file, size } = found;
  const headers = { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
  const range = /^bytes=([0-9]+)-([0-9]*)$/.exec(req.headers.range || '');
  let start = 0, end = size - 1, status = 200;
  if (range) {
    start = Number(range[1]);
    end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = size ? end - start + 1 : 0;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || !size) { res.end(); return; }
  createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
}).listen(PORT, '127.0.0.1', () => console.log(`http://127.0.0.1:${PORT}`));
