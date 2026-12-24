export const LEFT_MAX = 512 * 1024 * 1024;

function budget(most) {
  let used = 0;
  return {
    take(size) {
      if (used + size > most) return false;
      used += size;
      return true;
    },
    give(size) {
      used -= size;
    },
  };
}

function inMemory(bytes, attr, room, users) {
  let data = bytes;
  let length = bytes.length;
  let open = users;
  const grow = (size) => {
    if (size <= data.length) return;
    const sizes = [Math.max(size, data.length * 2), size];
    const next = sizes.find((most) => room.take(most - data.length));
    if (next === undefined)
      throw Object.assign(new Error('deleted files'), { name: 'QuotaExceededError' });
    const larger = new Uint8Array(next);
    larger.set(data.subarray(0, length));
    data = larger;
  };
  return {
    read: (offset, count) => data.slice(offset, Math.min(offset + count, length)),
    write(offset, more) {
      grow(offset + more.length);
      data.set(more, offset);
      length = Math.max(length, offset + more.length);
      return more.length;
    },
    getattr: () => ({ ...attr, nlink: 0, size: length }),
    setattr({ mode, size }) {
      if (mode !== undefined) attr.mode = mode & 0o777;
      if (size === undefined) return;
      grow(size);
      if (size < length) data.fill(0, size, length);
      length = size;
    },
    close() {
      open -= 1;
      if (!open) room.give(data.length);
    },
  };
}

export function openFiles(guarded, helpers, most = LEFT_MAX) {
  const { setMode, setOwner, attrOf, synced, saved, key } = helpers;
  const room = budget(most);
  const all = new Set();

  function open(path, handle, flags) {
    const one = { kind: 'file', path, handle, left: null };
    let writable = null;
    let writing = Promise.resolve();
    const flush = async () => {
      if (!writable) return;
      const stream = writable;
      writable = null;
      await saved(one.path, () => stream.close());
    };
    const commit = async () => {
      await writing;
      await flush();
    };
    const queued = (work) => {
      const step = writing.then(work);
      writing = step.catch(() => {});
      return guarded(one.path, () => step);
    };
    const writer = async () => {
      writable ??= await one.handle.createWritable({ keepExistingData: true });
      return writable;
    };
    one.hold = (until) => {
      const before = writing;
      writing = before.then(() => until);
      return before.then(flush);
    };
    all.add(one);
    const file = {
      read: (offset, length) =>
        guarded(one.path, async () => {
          await commit();
          if (one.left) return one.left.read(offset, length);
          const blob = await one.handle.getFile();
          return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
        }),
      getattr: () =>
        guarded(one.path, async () => {
          await commit();
          return one.left ? one.left.getattr() : attrOf(one.path, one);
        }),
      async setattr(change) {
        await queued(async () => {
          if (one.left) return one.left.setattr(change);
          if (change.uid !== undefined) await setOwner(one.path, change.uid, one);
          if (change.mode !== undefined) await setMode(one.path, change.mode, 'file');
          if (change.size !== undefined) await (await writer()).truncate(change.size);
        });
      },
      fsync: () => guarded(one.path, commit),
      close: () =>
        guarded(one.path, async () => {
          await commit();
          all.delete(one);
          if (one.left) one.left.close();
          else await synced?.(one.path);
        }),
    };
    if (!flags.write) return file;
    return {
      ...file,
      write: (offset, data) =>
        queued(async () => {
          if (one.left) return one.left.write(offset, data);
          const stream = await writer();
          await stream.write({ type: 'write', position: offset, data: data.slice() });
          return data.byteLength;
        }),
    };
  }

  async function held(path, work) {
    const files = [...all].filter((one) => !one.left && key(one.path) === key(path));
    const ready = Promise.withResolvers();
    try {
      await Promise.all(files.map((one) => one.hold(ready.promise)));
      return await work(files);
    } finally {
      ready.resolve();
    }
  }

  return {
    open,
    leaving: (path, remove) =>
      held(path, async (files) => {
        if (!files.length) return remove();
        const file = await files[0].handle.getFile();
        if (!room.take(file.size)) return remove();
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const left = inMemory(bytes, await attrOf(path, files[0]), room, files.length);
          await remove();
          for (const one of files) one.left = left;
        } catch (error) {
          room.give(file.size);
          throw error;
        }
      }),
    moving: (from, to, move) =>
      held(from, async (files) => {
        const handle = await move();
        for (const one of files) Object.assign(one, { path: to, handle });
      }),
  };
}
