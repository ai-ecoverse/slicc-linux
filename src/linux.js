import { CA_FILE, readCa } from '@ai-ecoverse/slicc-runtime/network';
import { linuxBox } from './box.js';
import { kernelChmod, kernelMeta, kernelNotice, opfsFs } from './fs.js';
import { choose, inventory, layersFor, merged, messageOf, probe, UNKERNEL } from './images.js';
import { PAM_PACKAGE, pamPath, sudoApprovals } from './pam.js';
import { loadSdk } from './sdk.js';

export const OPTIONS_KEY = 'slicc-linux';
export const DISTROS = ['none', 'alpine', 'debian'];
export const LISTING_MS = 1000;

export function defaults(scope = globalThis) {
  const isolated = scope.crossOriginIsolated === true;
  const cores = Number(scope.navigator?.hardwareConcurrency) || 1;
  return {
    distro: 'alpine',
    static: 'none',
    worker: true,
    cpus: isolated ? Math.max(1, Math.min(4, cores)) : 1,
    net: true,
    data: true,
    pam: false,
  };
}

const TYPES = {
  distro: (v) => DISTROS.includes(v),
  static: (v) => DISTROS.includes(v),
  worker: (v) => typeof v === 'boolean',
  cpus: (v) => Number.isInteger(v) && v > 0 && v <= 16,
  net: (v) => typeof v === 'boolean',
  data: (v) => typeof v === 'boolean',
  pam: (v) => typeof v === 'boolean',
};

export function linuxOptions(storage, { scope = globalThis, warn } = {}) {
  const base = defaults(scope);
  const text = storage.getItem(OPTIONS_KEY);
  if (!text) return base;
  let given;
  try {
    given = JSON.parse(text);
  } catch {
    warn(`${OPTIONS_KEY} isn't JSON; the Linux box keeps its defaults`);
    return base;
  }
  const out = { ...base };
  for (const [name, valid] of Object.entries(TYPES))
    if (given && valid(given[name])) out[name] = given[name];
  if (!out.worker) out.cpus = 1;
  return out;
}

function cached(open) {
  let value = null;
  const get = () => {
    value ??= Promise.resolve()
      .then(open)
      .catch((error) => {
        value = null;
        throw error;
      });
    return value;
  };
  return get;
}

function pamSetup(host, settings, installed, distro, log) {
  const path = pamPath(distro);
  if (!settings.pam || !path) return undefined;
  if (!installed.names.includes(PAM_PACKAGE) || typeof host.approve !== 'function') {
    log(`pam: needs ${PAM_PACKAGE} and the host's approvals; sudo stays as the image has it`);
    return undefined;
  }
  return async (vm, target) => {
    target.pam = await sudoApprovals(vm, {
      distro,
      url: host.files(PAM_PACKAGE, path),
      approve: host.approve.bind(host),
      online: target.net !== 'off',
      log,
    });
  };
}

export async function caOf(client, root) {
  try {
    const kernel = await client();
    const text = await kernel.fs.readText(CA_FILE);
    if (text) return text;
  } catch {}
  return readCa(root);
}

export function createLinux(host, { load, scope = globalThis, now = () => Date.now() } = {}) {
  const log = (line) => host.log(line);
  const settings = () => linuxOptions(host.storage, { scope, warn: log });
  const client = cached(() => host.kernel());
  const meta = kernelMeta(client);
  const chmod = kernelChmod(client);
  const notice = kernelNotice(client);
  const boxes = new Map();
  const busy = new Map();
  const sdks = new Map();
  const unkernel = (version) => {
    if (!sdks.has(version))
      sdks.set(
        version,
        cached(() => loadSdk(host.files(UNKERNEL, 'dist/web.mjs'), version, { load }))
      );
    return sdks.get(version)();
  };

  const fs = (options) => opfsFs(host.root, { ...options, meta, chmod, notice });
  const listing = { at: -Infinity, value: null };
  const installedNow = () => {
    if (now() - listing.at < LISTING_MS) return listing.value;
    listing.at = now();
    listing.value = Promise.all([
      host.runtimes(),
      probe((pkg, path) => host.files(pkg, path)),
    ]).then(([listed, probed]) => inventory(merged(listed ?? [], probed)));
    listing.value.catch(() => {
      listing.at = -Infinity;
    });
    return listing.value;
  };
  const running = () => new Set([...boxes].filter(([, box]) => box.running).map(([name]) => name));

  function makeBox(distro, installed, options) {
    const image = installed.rootfs[distro];
    const layers = distro === 'none' ? [] : layersFor(distro, installed.layers);
    return linuxBox({
      load: () => unkernel(installed.unkernel.version),
      distro: image ? { name: distro, url: String(host.files(image.pkg, image.image)) } : null,
      layers: layers.map((layer) => ({
        ...layer,
        url: String(host.files(layer.pkg, layer.image)),
      })),
      data: options.data && distro !== 'none' ? `slicc-linux-${distro}` : null,
      worker: options.worker,
      cpus: options.cpus,
      root: host.root,
      fs,
      ca: () => caOf(client, host.root),
      ...(options.net ? { dial: host.network.dial.bind(host.network) } : {}),
      setup: pamSetup(host, options, installed, distro, log),
      log,
    });
  }

  async function boxFor(distro, installed) {
    const wanted = distro === 'none' ? [] : layersFor(distro, installed.layers).map((l) => l.id);
    const have = boxes.get(distro);
    const stale = have && have.layers.join() !== wanted.join() && !(busy.get(distro) > 0);
    if (stale) await have.stop();
    if (!have || stale) boxes.set(distro, makeBox(distro, installed, settings()));
    return boxes.get(distro);
  }

  function retain(distro) {
    busy.set(distro, (busy.get(distro) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      busy.set(distro, busy.get(distro) - 1);
    };
  }

  async function hold(distro, work) {
    const release = retain(distro);
    try {
      return await work();
    } finally {
      release();
    }
  }

  async function pick(request) {
    const installed = await installedNow();
    const choice = choose(request.info ?? null, installed, {
      running: running(),
      settings: settings(),
    });
    if (choice.distro) return { choice, installed };
    const message = messageOf(choice, {
      argv0: request.argv0,
      info: request.info,
      installed,
    });
    return { refused: message };
  }

  async function stop() {
    const all = [...boxes.values()];
    boxes.clear();
    await Promise.allSettled(all.map((box) => box.stop()));
  }

  return {
    boxes,
    busy,
    settings,
    client,
    pick,
    boxFor,
    hold,
    retain,
    installedNow,
    stop,
    log,
  };
}
