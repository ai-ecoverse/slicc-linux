import { facadeAddress } from '@ai-ecoverse/slicc-runtime/launcher';
import { pack, unpacker } from './wire.js';

export const GREETING_MS = 10000;
const PLAIN = 0o777;
const FOLDER = 0o7777;

const typeOf = (st) => (st.isDirectory ? 'dir' : st.isSymbolicLink ? 'symlink' : 'file');
const inside = (path, name) => `${path === '/' ? '' : path}/${name}`;

export function attrOf(st) {
  const type = typeOf(st);
  return {
    type,
    mode: (st.mode ?? 0) & (type === 'dir' ? FOLDER : PLAIN),
    uid: st.uid ?? 0,
    gid: st.gid ?? 0,
    size: st.size,
    atimeMs: st.atimeMs,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    nlink: st.nlink,
  };
}

export function operations(ctx) {
  const { fs } = ctx;
  const open = new Map();
  let next = 0;
  const kept = (file) => {
    next += 1;
    open.set(next, file);
    return { fd: next };
  };
  const at = (fd) => {
    const file = open.get(fd);
    if (!file) throw Object.assign(new Error('not an open file'), { code: 'EBADF' });
    return file;
  };

  async function change(path, { mode, uid, gid, size, atimeMs, mtimeMs }) {
    const st = await fs.lstat(path);
    if (st.isSymbolicLink) return;
    if (size !== undefined) {
      const file = await ctx.open(path, { write: true });
      try {
        await file.truncate(size);
      } finally {
        await file.close();
      }
    }
    if (uid !== undefined || gid !== undefined)
      await fs.chown(path, uid ?? st.uid ?? 0, gid ?? st.gid ?? 0);
    if (mode !== undefined) await fs.chmod(path, mode & (st.isDirectory ? FOLDER : PLAIN));
    if (atimeMs !== undefined || mtimeMs !== undefined)
      await fs.utimes(path, atimeMs ?? st.atimeMs ?? 0, mtimeMs ?? st.mtimeMs ?? 0);
  }

  return {
    getattr: async ({ path }) => attrOf(await fs.lstat(path)),
    async readdir({ path }) {
      const names = await fs.readdir(path);
      const rows = await Promise.all(
        names.map(async (name) => {
          const st = await fs.lstat(inside(path, name)).catch(() => null);
          return st && { name, ...attrOf(st) };
        })
      );
      return rows.filter(Boolean);
    },
    readlink: ({ path }) => fs.readlink(path),
    open: async ({ path, read, write, truncate }) =>
      kept(await ctx.open(path, { read: read || !write, write, truncate, nonblock: true })),
    create: async ({ path, mode }) =>
      kept(
        await ctx.open(path, {
          read: true,
          write: true,
          create: true,
          exclusive: true,
          mode: mode & PLAIN,
        })
      ),
    mkdir: ({ path, mode }) => fs.mkdir(path, { mode: mode & FOLDER }),
    symlink: ({ path, target }) => fs.symlink(target, path),
    link: ({ target, path }) => fs.link(target, path),
    remove: ({ path, dir }) => (dir ? fs.rm(path) : fs.unlink(path)),
    rename: ({ from, to }) => fs.rename(from, to),
    setattr: ({ path, attr }) => change(path, attr),
    statfs: ({ path }) => fs.statfs(path),
    read: ({ fd, offset, length }) => at(fd).read(offset, length),
    write: ({ fd, offset }, body) => at(fd).write(offset, body),
    sync: ({ fd }) => at(fd).sync(),
    async close({ fd }) {
      const file = at(fd);
      open.delete(fd);
      await file.close();
    },
  };
}

export default async function main(ctx, greetingMs = GREETING_MS) {
  const conn = await ctx.net.connect(facadeAddress(ctx.env, 'linux', 7401));
  const reader = conn.readable.getReader();
  const writer = conn.writable.getWriter();
  const parse = unpacker();
  const does = operations(ctx);
  await ctx.umask(0);
  const reply = async (id, work) => {
    try {
      const value = await work();
      const bytes = value instanceof Uint8Array;
      await writer.write(pack({ id, ...(bytes ? {} : { value }) }, bytes ? value : undefined));
    } catch (error) {
      await writer.write(
        pack({ id, error: error?.code ?? 'EIO', message: String(error?.message ?? error) })
      );
    }
  };
  const alone = setTimeout(() => void reader.cancel().catch(() => {}), greetingMs);
  for (;;) {
    const { done, value } = await reader.read();
    clearTimeout(alone);
    if (done) return 0;
    for (const { head, body } of parse(value))
      void reply(head.id, () => does[head.op](head, body)).catch(() => {});
  }
}
