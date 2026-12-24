function inMemory(bytes, attr) {
  let data = bytes;
  const resize = (size) => {
    const next = new Uint8Array(size);
    next.set(data.subarray(0, size));
    data = next;
  };
  return {
    read: (offset, length) => data.slice(offset, offset + length),
    write(offset, more) {
      if (offset + more.length > data.length) resize(offset + more.length);
      data.set(more, offset);
      return more.length;
    },
    getattr: () => ({ ...attr, nlink: 0, size: data.length }),
    setattr({ mode, size }) {
      if (mode !== undefined) attr.mode = mode & 0o777;
      if (size !== undefined) resize(size);
    },
  };
}

export function openFiles({ guarded, setMode, setOwner, attrOf, synced, saved, key }) {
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
          if (!one.left) await synced?.(one.path);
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
    const files = [...all].filter((one) => key(one.path) === key(path));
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
        const left = inMemory(
          new Uint8Array(await file.arrayBuffer()),
          await attrOf(path, files[0])
        );
        await remove();
        for (const one of files) one.left = left;
      }),
    moving: (from, to, move) =>
      held(from, async (files) => {
        const handle = await move();
        for (const one of files) Object.assign(one, { path: to, handle });
      }),
  };
}
