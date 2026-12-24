const kind = { FsError: null };

const fail = (code, message) => new kind.FsError(code, message);

function parts(path) {
  return path.split('/').filter((part) => part && part !== '.');
}

function missing(path) {
  return fail('ENOENT', path);
}

function domError(error, path) {
  if (error instanceof kind.FsError) return error;
  switch (error?.name) {
    case 'NotFoundError':
      return fail('ENOENT', path);
    case 'TypeMismatchError':
      return fail('ENOTDIR', path);
    case 'InvalidModificationError':
      return fail('ENOTEMPTY', path);
    case 'NoModificationAllowedError':
      return fail('EBUSY', path);
    case 'QuotaExceededError':
      return fail('ENOSPC', path);
    case 'NotAllowedError':
      return fail('EACCES', path);
    default:
      return fail('EIO', `${path}: ${error?.message ?? error}`);
  }
}

async function guarded(path, action) {
  try {
    return await action();
  } catch (error) {
    throw domError(error, path);
  }
}

function openFile(path, handle, flags, { setMode, attrOf, synced, saved }) {
  let writable = null;
  let writing = Promise.resolve();
  const commit = async () => {
    await writing;
    if (!writable) return;
    const open = writable;
    writable = null;
    await saved(path, () => open.close());
  };
  const writer = async () => {
    writable ??= await handle.createWritable({ keepExistingData: true });
    return writable;
  };
  return {
    async read(offset, length) {
      return guarded(path, async () => {
        await commit();
        const file = await handle.getFile();
        return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
      });
    },
    ...(flags.write
      ? {
          write(offset, data) {
            const step = writing.then(async () => {
              const stream = await writer();
              await stream.write({
                type: 'write',
                position: offset,
                data: data.slice(),
              });
              return data.byteLength;
            });
            writing = step.catch(() => {});
            return guarded(path, () => step);
          },
        }
      : {}),
    async getattr() {
      await commit();
      return guarded(path, () => attrOf(path, { kind: 'file', handle }));
    },
    async setattr(attr) {
      if (attr.mode !== undefined) await setMode(path, attr.mode, 'file');
      if (attr.size === undefined) return;
      await guarded(path, async () => {
        const stream = await writer();
        await stream.truncate(attr.size);
      });
    },
    fsync: () => guarded(path, commit),
    close: () =>
      guarded(path, async () => {
        await commit();
        await synced?.(path);
      }),
  };
}

function linkOps({ meta, hidden, key, owned, entry, attrOf }) {
  const linked = async (path) => {
    if (!meta || hidden.has(key(path))) return undefined;
    return (await meta(key(path)))?.link;
  };
  return {
    getattr: (path) =>
      guarded(path, async () => {
        const found = await entry(path).catch((error) => error);
        if (!(found instanceof Error)) return attrOf(path, found);
        const link = found.name === 'NotFoundError' ? await linked(path) : undefined;
        if (link === undefined) throw found;
        return { type: 'symlink', ...(await owned(path)), mode: 0o777, size: link.length };
      }),
    ...(meta
      ? {
          readlink: (path) =>
            guarded(path, async () => {
              const link = await linked(path);
              if (link === undefined) throw fail('EINVAL', path);
              return link;
            }),
        }
      : {}),
  };
}

function mutations({ dir, entry, setMode, told, made, forget, carry, helpers }) {
  return {
    create: (path, mode) =>
      guarded(path, async () => {
        const names = parts(path);
        const parent = await dir(names.slice(0, -1));
        const name = names.at(-1);
        const exists = await parent
          .getFileHandle(name)
          .then(() => true)
          .catch(() =>
            parent
              .getDirectoryHandle(name)
              .then(() => true)
              .catch(() => false)
          );
        if (exists) throw fail('EEXIST', path);
        const handle = await parent.getFileHandle(name, { create: true });
        told(path);
        await made(path);
        await setMode(path, mode, 'file');
        return openFile(
          path,
          handle,
          { read: true, write: true, truncate: false, append: false },
          helpers
        );
      }),

    mkdir: (path, mode) =>
      guarded(path, async () => {
        const names = parts(path);
        const parent = await dir(names.slice(0, -1));
        const name = names.at(-1);
        const exists = await entry(path)
          .then(() => true)
          .catch(() => false);
        if (exists) throw fail('EEXIST', path);
        await parent.getDirectoryHandle(name, { create: true });
        told(path);
        await made(path);
        await setMode(path, mode, 'directory');
      }),

    remove: (path, isDir) =>
      guarded(path, async () => {
        const names = parts(path);
        const parent = await dir(names.slice(0, -1));
        const found = await entry(path);
        if (isDir && found.kind !== 'directory') throw fail('ENOTDIR', path);
        if (!isDir && found.kind === 'directory') throw fail('EISDIR', path);
        await parent.removeEntry(names.at(-1));
        told(path);
        forget(path);
      }),

    rename: (from, to) =>
      guarded(from, async () => {
        const found = await entry(from);
        const names = parts(to);
        const parent = await dir(names.slice(0, -1));
        if (typeof found.handle.move !== 'function') throw fail('EXDEV', from);
        const existing = await entry(to).catch(() => null);
        if (existing?.kind === 'file' && found.kind === 'file')
          await parent.removeEntry(names.at(-1));
        const carried = await carry(from, to, found.kind);
        await found.handle.move(parent, names.at(-1));
        told(from, to);
        await carried();
      }),
  };
}

const LATE = [20, 60, 200, 600];
const unseen = (error) =>
  error?.code === 'ENOENT' || /ENOENT|No such file/.test(String(error?.message));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function landed(chmod, at, modes) {
  const mode = modes.get(at);
  for (const wait of [...LATE, 0]) {
    try {
      await chmod(at, mode);
      if (modes.get(at) === mode) modes.delete(at);
      return true;
    } catch (error) {
      if (!wait || !unseen(error)) return false;
      await pause(wait);
      if (modes.get(at) !== mode) return true;
    }
  }
}

export function opfsFs(
  root,
  { FsError, uid = 1000, gid = 1000, hide = [], meta, chmod, notice } = {}
) {
  kind.FsError = FsError;
  const modes = new Map();
  const hidden = new Set(hide.map((path) => `/${parts(path).join('/')}`));
  const key = (path) => `/${parts(path).join('/')}`;
  const told = (...paths) => {
    if (!notice) return;
    const all = paths.flatMap((path) => [key(path), key(parts(path).slice(0, -1).join('/'))]);
    notice({ paths: [...new Set(all)] });
  };

  async function dir(names, create = false) {
    let handle = root;
    for (const name of names) handle = await handle.getDirectoryHandle(name, { create });
    return handle;
  }

  async function entry(path) {
    const names = parts(path);
    if (hidden.has(key(path))) throw missing(path);
    if (!names.length) return { kind: 'directory', handle: root };
    const parent = await dir(names.slice(0, -1));
    const name = names.at(-1);
    try {
      return { kind: 'file', handle: await parent.getFileHandle(name) };
    } catch (error) {
      if (error?.name !== 'TypeMismatchError' && error?.name !== 'NotFoundError') throw error;
    }
    return { kind: 'directory', handle: await parent.getDirectoryHandle(name) };
  }

  const own = new Map();
  const above = (path) => key(parts(path).slice(0, -1).join('/'));
  const bitsOf = (kind) => (kind === 'directory' ? 0o7777 : 0o777);

  async function owns(path, given, modified) {
    const mine = own.get(key(path));
    if (!mine) return false;
    const other = given && given.uid !== uid && given.uid !== (await meta(above(path)))?.uid;
    if (!other && (mine.saving > 0 || !(modified > mine.at))) return true;
    own.delete(key(path));
    return false;
  }

  async function owned(path, kind, modified) {
    const at = key(path);
    const given = await meta?.(at);
    const ids = (await owns(path, given, modified)) ? { uid, gid } : (given ?? {});
    const mode = modes.get(at) ?? given?.mode ?? (kind === 'directory' ? 0o700 : 0o600);
    return { mode: mode & bitsOf(kind), uid: ids.uid ?? 0, gid: ids.gid ?? 0 };
  }

  const keep = (path) => own.set(key(path), { at: Date.now(), saving: 0 });

  async function made(path) {
    const parent = await owned(above(path), 'directory');
    const bits = parent.uid === uid ? 0o200 : parent.gid === gid ? 0o020 : 0o002;
    if (parent.mode & bits) keep(path);
  }

  async function saved(path, save) {
    const mine = own.get(key(path)) ?? {};
    mine.saving += 1;
    try {
      await save();
    } finally {
      mine.saving -= 1;
      mine.at = Date.now();
    }
    told(path);
  }

  function forget(path) {
    modes.delete(key(path));
    own.delete(key(path));
    meta?.forget?.(key(path));
  }

  async function attrOf(path, found) {
    if (found.kind === 'directory')
      return { type: 'dir', ...(await owned(path, 'directory')), size: 4096 };
    const file = await found.handle.getFile();
    return {
      type: 'file',
      ...(await owned(path, 'file', file.lastModified)),
      size: file.size,
      mtimeMs: file.lastModified,
      ctimeMs: file.lastModified,
    };
  }

  const unsynced = new Set();
  async function sync(path) {
    const at = key(path);
    if (!chmod || !modes.has(at)) return;
    if (await landed(chmod, at, modes)) unsynced.delete(at);
    else unsynced.add(at);
    meta?.forget?.(at);
  }

  async function setMode(path, mode, kind) {
    modes.set(key(path), mode & bitsOf(kind));
    meta?.forget?.(key(path));
    await sync(path);
  }

  const synced = (path) => (unsynced.has(key(path)) ? sync(path) : undefined);

  async function carry(from, to, kind) {
    const was = await owned(from, kind);
    return async () => {
      forget(from);
      forget(to);
      if (was.uid === uid) keep(to);
      if ((await meta?.(key(to)))?.mode !== was.mode) await setMode(to, was.mode, kind);
    };
  }

  const helpers = { setMode, attrOf, synced, saved };

  return {
    ...linkOps({ meta, hidden, key, owned, entry, attrOf }),

    readdir: (path) =>
      guarded(path, async () => {
        const found = await entry(path);
        if (found.kind !== 'directory') throw fail('ENOTDIR', path);
        const list = [];
        for await (const [name, handle] of found.handle.entries()) {
          if (hidden.has(key(`${path}/${name}`))) continue;
          list.push({
            name,
            type: handle.kind === 'directory' ? 'dir' : 'file',
          });
        }
        return list;
      }),

    open: (path, flags) =>
      guarded(path, async () => {
        const found = await entry(path);
        if (found.kind !== 'file') throw fail('EISDIR', path);
        const file = openFile(path, found.handle, flags, helpers);
        if (flags.truncate && flags.write) await file.setattr({ size: 0 });
        return file;
      }),

    ...mutations({ dir, entry, setMode, told, made, forget, carry, helpers }),

    setattr: (path, attr) =>
      guarded(path, async () => {
        const found = await entry(path);
        if (attr.mode !== undefined) await setMode(path, attr.mode, found.kind);
        if (attr.size !== undefined && found.kind === 'file') {
          const stream = await found.handle.createWritable({
            keepExistingData: true,
          });
          await stream.truncate(attr.size);
          await saved(path, () => stream.close());
        }
      }),

    async statfs() {
      const { quota = 0, usage = 0 } = (await navigator.storage?.estimate?.()) ?? {};
      const bsize = 4096;
      return {
        bsize,
        blocks: Math.floor(quota / bsize),
        bfree: Math.floor((quota - usage) / bsize),
      };
    },
  };
}

export function kernelMeta(client, { ttl = 1000, now = () => Date.now() } = {}) {
  const cache = new Map();
  const ask = async (path) => {
    const { fs } = await client();
    const st = await fs.lstat(path);
    const link = st.isSymbolicLink ? await fs.readlink(path) : undefined;
    return {
      mode: st.mode & 0o7777,
      ...(st.uid === undefined ? {} : { uid: st.uid }),
      ...(st.gid === undefined ? {} : { gid: st.gid }),
      ...(link === undefined ? {} : { link }),
    };
  };
  const meta = (path) => {
    const hit = cache.get(path);
    if (hit && now() - hit.at < ttl) return hit.value;
    const value = ask(path).catch(() => {
      cache.delete(path);
      return undefined;
    });
    cache.set(path, { at: now(), value });
    return value;
  };
  meta.forget = (path) => (path === undefined ? cache.clear() : cache.delete(path));
  return meta;
}

export function kernelChmod(client) {
  return async (path, mode) => {
    const kernel = await client();
    if (typeof kernel.chmod === 'function') return kernel.chmod(path, mode);
    if (typeof kernel.fs?.chmod === 'function') return kernel.fs.chmod(path, mode);
    const done = await kernel.run(['chmod', mode.toString(8), path]);
    if (done.status !== 0)
      throw Object.assign(new Error(done.stderr?.trim() || `chmod ${path}`), {
        code: 'EPERM',
      });
  };
}

export function kernelNotice(client) {
  return (notice) => {
    void client()
      .then((kernel) => kernel.postFsNotice?.(notice))
      .catch(() => {});
  };
}
