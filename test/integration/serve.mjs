import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';

const TYPES = {
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
};

const HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'range',
  'access-control-expose-headers': 'content-length, content-range, accept-ranges',
  'cross-origin-resource-policy': 'cross-origin',
  'accept-ranges': 'bytes',
  'cache-control': 'no-store',
};

function rangeOf(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  if (!match) return null;
  const start = match[1] === '' ? size - Number(match[2]) : Number(match[1]);
  const end = match[1] === '' || match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  return start >= 0 && start <= end ? { start, end } : null;
}

export async function packageServer(dirs) {
  const counts = { ranges: 0, full: 0 };
  const server = createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, HEADERS).end();
      return;
    }
    const url = new URL(req.url, 'http://x');
    const [, scope, name, ...rest] = decodeURIComponent(url.pathname).split('/');
    const dir = dirs[`${scope}/${name}`];
    const path = dir && normalize(join(dir, ...rest));
    const info = path?.startsWith(dir) ? await stat(path).catch(() => null) : null;
    if (!info?.isFile()) {
      res.writeHead(404, HEADERS).end('not found');
      return;
    }
    const type = TYPES[extname(path)] ?? 'application/octet-stream';
    const range = req.headers.range ? rangeOf(req.headers.range, info.size) : null;
    if (req.headers.range && !range) {
      res.writeHead(416, { ...HEADERS, 'content-range': `bytes */${info.size}` }).end();
      return;
    }
    if (range) counts.ranges += 1;
    else counts.full += 1;
    const head = range
      ? {
          ...HEADERS,
          'content-type': type,
          'content-length': range.end - range.start + 1,
          'content-range': `bytes ${range.start}-${range.end}/${info.size}`,
        }
      : { ...HEADERS, 'content-type': type, 'content-length': info.size };
    res.writeHead(range ? 206 : 200, head);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(path, range ?? {}).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/`,
    counts,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
