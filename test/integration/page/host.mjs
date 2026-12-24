import {
  attachKernel,
  createKernel,
  fetchTransport,
} from '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js';
import { postFsNotice } from '/node_modules/@ai-ecoverse/slicc-kernel/dist/meta.js';
import {
  guestTransport,
  proxyNetwork,
} from '/node_modules/@ai-ecoverse/slicc-runtime/src/network.mjs';

const state = { kernel: null, client: null, page: null, logs: [], terminals: [], approvals: [] };

async function write(root, path, body, mode) {
  const names = path.split('/').filter(Boolean);
  let dir = root;
  for (const name of names.slice(0, -1)) dir = await dir.getDirectoryHandle(name, { create: true });
  const handle = await dir.getFileHandle(names.at(-1), { create: true });
  const writable = await handle.createWritable();
  await writable.write(body);
  await writable.close();
  return mode;
}

async function seed(root, files) {
  const modes = [];
  for (const [url, path, mode] of files) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: ${response.status}`);
    await write(root, path, await response.arrayBuffer());
    if (mode) modes.push([path, mode]);
  }
  return modes;
}

async function client() {
  const attached = await attachKernel(await state.kernel.connect());
  attached.chmod = (path, mode) => state.kernel.chmod(path, mode);
  attached.postFsNotice = postFsNotice;
  return attached;
}

function hostOf(root, { base, installed, runtimes }) {
  const network = proxyNetwork((address) => state.kernel.dial(address));
  return {
    kernel: client,
    root,
    files: (pkg, path) =>
      new URL(installed.includes(pkg) ? `${pkg}/${path}` : `missing/${pkg}/${path}`, base),
    network,
    serveFacade: async (name, hook) => (state.client ??= await client()).serveFacade(name, hook),
    storage: localStorage,
    log: (line) => state.logs.push(line),
    runtimes: async () => runtimes,
    approve: async (request) => {
      state.approvals.push(request);
      return globalThis.sliccAnswer ?? 'deny';
    },
  };
}

async function start(root, config) {
  state.config = config;
  state.module = await import(config.page);
  state.page = await state.module.activate(hostOf(root, config));
}

globalThis.sliccUpdate = async (config) => {
  await state.page.stop();
  await start(await navigator.storage.getDirectory(), config);
};

globalThis.sliccPs = async () =>
  (await (await client()).ps()).map(({ uid, argv }) => `${uid} ${argv.join(' ')}`);

globalThis.sliccLeave = async (name) => {
  await state.kernel.users.remove(name);
  await globalThis.sliccRestart();
  await state.kernel.users.add({ name });
};

globalThis.sliccDisks = async () =>
  (await indexedDB.databases()).map(({ name }) => name).filter((name) => /^kwdisk:/.test(name));

globalThis.sliccTeam = async (name, joins) => {
  await state.kernel.groups.add('team', { gid: 4321 });
  await state.kernel.groups[joins ? 'addMember' : 'removeMember']('team', name);
};

globalThis.sliccRestart = () => globalThis.sliccUpdate(state.config);

globalThis.sliccBoot = async (config) => {
  const root = await navigator.storage.getDirectory();
  const modes = await seed(root, config.files);
  localStorage.setItem('slicc-linux', JSON.stringify(config.options ?? {}));
  state.kernel = await createKernel({
    root,
    network: { transport: guestTransport(fetchTransport()) },
    commands: { append: ['/opt/slicc/runtimes/node_modules'] },
    facades: { linux: { port: 7401 } },
  });
  for (const [path, mode] of modes) await state.kernel.chmod(path, mode);
  for (const name of ['cone', 'scoop-one', 'scoop-two']) await state.kernel.users.add({ name });
  await start(root, config);
  return true;
};

globalThis.sliccSh = async (script, { cwd = '/home/t', stdin, user } = {}) => {
  state.client ??= await client();
  const began = performance.now();
  const result = await state.client.run(['bash', '-c', script], {
    cwd,
    ...(stdin === undefined ? {} : { stdin }),
    ...(user === undefined ? {} : { user }),
  });
  return { ...result, ms: Math.round(performance.now() - began) };
};

globalThis.sliccTerminal = async (script, { cwd = '/home/t', cols = 90, rows = 30, user } = {}) => {
  const out = { text: '', ended: null };
  const terminal = await state.kernel.openTerminal(['bash', '-c', script], {
    cwd,
    cols,
    rows,
    ...(user === undefined ? {} : { user }),
    onData: (bytes) => {
      out.text += typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes);
    },
  });
  void Promise.resolve(terminal.ended ?? terminal.exited).then((end) => {
    out.ended = end ?? true;
  });
  state.terminals.push({ terminal, out });
  return state.terminals.length - 1;
};

globalThis.sliccTerminalState = (id) => ({ ...state.terminals[id].out });
globalThis.sliccTerminalWrite = (id, text) => state.terminals[id].terminal.write(text);
globalThis.sliccLogs = () => [...state.logs];
globalThis.sliccApprovals = () =>
  state.approvals.map((r) => ({ user: r.user, command: r.command }));
globalThis.sliccGuest = async (options) => {
  const linux = await state.module.guest(options);
  const done = await linux.exec('sh', ['-c', options.script], { user: options.user ?? 'user' });
  return { ...done, layers: linux.layers, data: linux.data, info: { ...linux.info } };
};
document.title = 'ready';
globalThis.sliccDial = async (host, port) => {
  try {
    const conn = await proxyNetwork((address) => state.kernel.dial(address)).dial(host, port);
    conn.close();
    return 'ok';
  } catch (error) {
    return `${error.message} ${error.status ?? ''}`;
  }
};
