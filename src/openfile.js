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

export function openFiles({ guarded, setMode, attrOf, synced, saved, key }) {
  const all = new Set();
  const at = (path) => [...all].filter((one) => key(one.path) === key(path));

  function open(path, handle, flags) {
    const one = { kind: 'file', path, handle, left: null };
    let writable = null;
    let writing = Promise.resolve();
    const commit = async () => {
      await writing;
      if (!writable) return;
      const stream = writable;
      writable = null;
      await saved(one.path, () => stream.close());
    };
    const writer = async () => {
      writable ??= await one.handle.createWritable({ keepExistingData: true });
      return writable;
    };
    const attr = () => attrOf(one.path, one);
    one.commit = commit;
    all.add(one);
    const file = {
      async read(offset, length) {
        return guarded(one.path, async () => {
          if (one.left) return one.left.read(offset, length);
          await commit();
          const blob = await one.handle.getFile();
          return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
        });
      },
      async getattr() {
        await commit();
        return guarded(one.path, () => (one.left ? one.left.getattr() : attr()));
      },
      async setattr(change) {
        if (one.left) return one.left.setattr(change);
        if (change.mode !== undefined) await setMode(one.path, change.mode, 'file');
        if (change.size === undefined) return;
        await guarded(one.path, async () => {
          const stream = await writer();
          await stream.truncate(change.size);
        });
      },
      fsync: () => guarded(one.path, commit),
      close: () =>
        guarded(one.path, async () => {
          all.delete(one);
          await commit();
          if (!one.left) await synced?.(one.path);
        }),
    };
    if (!flags.write) return file;
    return {
      ...file,
      write(offset, data) {
        const step = writing.then(async () => {
          if (one.left) return one.left.write(offset, data);
          const stream = await writer();
          await stream.write({ type: 'write', position: offset, data: data.slice() });
          return data.byteLength;
        });
        writing = step.catch(() => {});
        return guarded(one.path, () => step);
      },
    };
  }

  return {
    open,
    async leave(path) {
      const files = at(path);
      if (!files.length) return;
      await Promise.all(files.map((one) => one.commit()));
      const file = await files[0].handle.getFile();
      const left = inMemory(new Uint8Array(await file.arrayBuffer()), await attrOf(path, files[0]));
      for (const one of files) one.left = left;
    },
    async moving(from, to) {
      const files = at(from);
      await Promise.all(files.map((one) => one.commit()));
      return (handle) => {
        for (const one of files) Object.assign(one, { path: to, handle });
      };
    },
  };
}
