import { pack, unpacker } from './wire.js';

export const GUEST_ID = 1000;
export const FRESH_MS = 1000;

export function swapped(own) {
  return (id) => {
    if (own === 0) return id;
    if (id === own) return GUEST_ID;
    return id === GUEST_ID ? own : id;
  };
}

const inside = (path, name) => `${path === '/' ? '' : path}/${name}`;

export function userFiles({ FsError, hide = [], uid, gid, now = () => Date.now() }) {
  const [user, group] = [swapped(uid), swapped(gid)];
  const hidden = new Set(hide);
  const pending = new Map();
  const listed = new Map();
  const parse = unpacker();
  const connected = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let gone = false;
  let out = null;
  let next = 0;

  function end(reason) {
    if (gone) return;
    gone = true;
    connected.reject(new Error(reason));
    connected.promise.catch(() => {});
    for (const { reject } of pending.values()) reject(new FsError('EIO', reason));
    pending.clear();
    conn.onclose?.(reason);
    closed.resolve(reason);
  }

  const conn = {
    set onmessage(listener) {
      out = listener;
      queueMicrotask(() => call('statfs', { path: '/' }).then(connected.resolve, connected.reject));
    },
    onclose: null,
    close: (reason) => end(reason ?? 'the file program ended'),
    send(bytes) {
      let messages;
      try {
        messages = parse(bytes);
      } catch (error) {
        return end(error.message);
      }
      for (const { head, body } of messages) {
        const call = pending.get(head.id);
        pending.delete(head.id);
        if (head.error) call?.reject(new FsError(String(head.error), String(head.message)));
        else call?.resolve('value' in head ? head.value : body);
      }
    },
  };

  function call(op, args, body) {
    if (gone) return Promise.reject(new FsError('EIO', 'the file program has ended'));
    next += 1;
    const { promise, resolve, reject } = Promise.withResolvers();
    pending.set(next, { resolve, reject });
    out(pack({ id: next, op, ...args }, body));
    return promise;
  }

  function seen(path) {
    if (hidden.has(path)) throw new FsError('ENOENT', path);
    return path;
  }

  const shown = (attr) => ({ ...attr, uid: user(attr.uid), gid: group(attr.gid) });

  const changes = (op, args) => {
    listed.clear();
    return call(op, args);
  };

  function settings(attr) {
    return {
      ...attr,
      ...(attr.uid === undefined ? {} : { uid: user(attr.uid) }),
      ...(attr.gid === undefined ? {} : { gid: group(attr.gid) }),
    };
  }

  const file = ({ fd }) => ({
    read: (offset, length) => call('read', { fd, offset, length }),
    write: (offset, data) => {
      listed.clear();
      return call('write', { fd, offset }, data);
    },
    fsync: () => call('sync', { fd }),
    close: () => changes('close', { fd }),
  });

  const visible = async (path) =>
    (await call('readdir', { path: seen(path) })).filter(
      ({ name }) => !hidden.has(inside(path, name))
    );

  const fs = {
    top: async () =>
      (await visible('/')).filter(({ type }) => type === 'dir').map(({ name }) => name),
    async getattr(path) {
      const known = listed.get(seen(path));
      listed.delete(path);
      if (known && now() - known.at < FRESH_MS) return shown(known.attr);
      return shown(await call('getattr', { path }));
    },
    async readdir(path) {
      const rows = await visible(path);
      const at = now();
      listed.clear();
      for (const { name, ...attr } of rows) listed.set(inside(path, name), { at, attr });
      return rows.map(({ name, type }) => ({ name, type }));
    },
    readlink: async (path) => call('readlink', { path: seen(path) }),
    open: async (path, { read, write, truncate }) =>
      file(await changes('open', { path: seen(path), read, write, truncate })),
    create: async (path, mode) => file(await changes('create', { path: seen(path), mode })),
    mkdir: async (path, mode) => changes('mkdir', { path: seen(path), mode }),
    symlink: async (path, target) => changes('symlink', { path: seen(path), target }),
    link: async (target, path) => changes('link', { target: seen(target), path: seen(path) }),
    remove: async (path, dir) => changes('remove', { path: seen(path), dir }),
    rename: async (from, to) => changes('rename', { from: seen(from), to: seen(to) }),
    setattr: async (path, attr) => changes('setattr', { path: seen(path), attr: settings(attr) }),
    statfs: () => call('statfs', { path: '/' }),
    close: () => end('the Linux box stopped'),
  };

  return {
    conn,
    fs,
    connected: connected.promise,
    closed: closed.promise,
    end,
  };
}
