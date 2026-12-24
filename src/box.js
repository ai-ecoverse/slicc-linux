import { proxyEnv, readCa } from '@ai-ecoverse/slicc-runtime/network';
import { HIDDEN, MOUNT, sharedDirs, topNames } from '@ai-ecoverse/slicc-runtime/paths';
import { CA_ENV, guestScript, serveProxy, sevenBackend } from './net.js';
import { argv0Shell, bindScript, LINUX_RESERVED, plainMount } from './paths.js';

export const LAYERS = '/run/slicc/layers';
export const DATA = '/data';
export const BOX64_BINFMT =
  ':box64:M::\\x7fELF\\x02\\x01\\x01\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x02\\x00\\x3e\\x00:\\xff\\xff\\xff\\xff\\xff\\xfe\\xfe\\x00\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xfe\\xff\\xff\\xff:/usr/bin/box64:';

const quote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;
const letter = (n) => String.fromCharCode(97 + n);

export function layerScript(layers, first = 1) {
  const lines = [];
  layers.forEach((layer, i) => {
    const mnt = `${LAYERS}/${layer.id}`;
    lines.push(`mkdir -p ${mnt}`, `mount -t erofs -o ro /dev/wd${letter(first + i)} ${mnt}`);
    for (const [target, source] of Object.entries(layer.binds ?? {})) {
      const from = quote(`${mnt}/${source}`);
      const to = quote(target);
      lines.push(
        `if [ -d ${from} ]; then mkdir -p ${to}; else mkdir -p "$(dirname ${to})" && { [ -e ${to} ] || : > ${to}; }; fi`,
        `mount --bind ${from} ${to}`
      );
    }
  });
  if (layers.some((layer) => layer.id === 'box64'))
    lines.push(
      `if [ -w /proc/sys/fs/binfmt_misc/register ] && [ ! -e /proc/sys/fs/binfmt_misc/box64 ]; then printf '%s' ${quote(BOX64_BINFMT)} > /proc/sys/fs/binfmt_misc/register || true; fi`
    );
  return lines.length ? `set -e\n${lines.join('\n')}\n` : '';
}

export const GRANTS = ['/etc/sudoers.d/kw-user', '/etc/doas.d/kw-user.conf'];

const LOCKED = [
  'set -e',
  plainMount(MOUNT),
  'for name in symlinks hardlinks; do echo 1 > /proc/sys/fs/protected_$name; done',
];
const PLAIN = `! grep '^kw9p:' /proc/mounts | grep -v nosuid,nodev`;

export function lockScript(image) {
  if (!image)
    return [
      ...LOCKED,
      'chmod 755 /',
      'if ! grep -q "^user:" /etc/passwd; then',
      '  mkdir -p /run/home-user',
      '  addgroup -g 1000 user',
      '  adduser -D -H -u 1000 -G user -h /run/home-user -s /bin/sh user',
      'fi',
      'chown 1000:1000 /run/home-user',
      '',
    ].join('\n');
  return [
    ...LOCKED,
    `rm -f ${GRANTS.join(' ')}`,
    "if [ -d /etc/doas.d ]; then printf 'permit nopass keepenv root\\n' > /etc/doas.d/slicc-root.conf; chmod 0400 /etc/doas.d/slicc-root.conf; fi",
    '',
  ].join('\n');
}

export function envOf(net) {
  if (net === 'proxy') return { ...CA_ENV, ...proxyEnv() };
  return net === 'transparent' ? { ...CA_ENV } : {};
}

export function layerMounts(layers) {
  return Object.fromEntries(layers.map((layer) => [layer.id, `${LAYERS}/${layer.id}`]));
}

export async function holdLock(locks, name) {
  if (!locks?.request) return { held: false, release() {} };
  let release = () => {};
  const held = await new Promise((resolve) => {
    locks
      .request(name, { ifAvailable: true }, (lock) => {
        if (!lock) return resolve(false);
        resolve(true);
        return new Promise((done) => {
          release = done;
        });
      })
      .catch(() => resolve(false));
  });
  return { held, release: () => release() };
}

function disksOf({ layers, data, lock }) {
  const disks = layers.map((layer) => ({
    kind: 'http',
    url: layer.url,
    readOnly: true,
  }));
  if (data)
    disks.push({
      kind: 'data',
      template: 'bundled',
      name: data,
      mode: lock.held ? 'persistent' : 'snapshot',
      optional: true,
    });
  return disks;
}

async function runRoot(vm, script, what, log) {
  if (!script) return true;
  const done = await vm.exec('sh', ['-c', script], { user: 'root', env: { TMPDIR: '/run' } });
  if (done.exitCode === 0) return true;
  log(`${what} failed: ${(done.stderr || done.stdout).trim()}`);
  return false;
}

export function linuxBox({
  load,
  distro = null,
  layers = [],
  data = null,
  worker = true,
  cpus = 1,
  root,
  fs,
  dial,
  ca = () => readCa(root),
  setup = async () => {},
  locks = globalThis.navigator?.locks,
  now = () => performance.now(),
  log = () => {},
}) {
  let started = null;
  let current = null;
  const name = distro?.name ?? 'none';
  const info = {
    state: 'off',
    bootMs: null,
    distro: name,
    worker,
    net: 'off',
    netMs: null,
    layers: layers.map((layer) => layer.id),
    data: null,
  };
  const wired = Boolean(dial);

  async function connect(vm, transparent) {
    const began = now();
    if (!transparent) serveProxy(vm, { dial });
    const pem = await Promise.resolve()
      .then(ca)
      .catch(() => '');
    const ok = await runRoot(vm, guestScript({ pem, proxy: !transparent }), 'network setup', log);
    info.netMs = Math.round(now() - began);
    info.net = ok ? (transparent ? 'transparent' : 'proxy') : 'failed';
    return ok ? info.net : 'off';
  }

  async function createVm(unkernel, lock, backend) {
    return unkernel.createKernel({
      ...(distro ? { distro: distro.url } : {}),
      worker,
      ...(worker && cpus > 1 ? { cpus } : {}),
      ...(backend ? { net: backend } : {}),
      disks: disksOf({ layers, data, lock }),
      mounts: {
        [MOUNT]: fs({ FsError: unkernel.FsError, hide: HIDDEN }),
      },
      log: (line) => log(line),
    });
  }

  async function prepare(vm, lock) {
    if (!(await runRoot(vm, lockScript(Boolean(distro)), 'first setup', log)))
      throw new Error("the Linux box couldn't set up its users and mounts");
    const shared = new Set(distro ? sharedDirs(await topNames(root), LINUX_RESERVED) : []);
    if (shared.size && !(await runRoot(vm, bindScript([...shared]), 'bind mounts', log)))
      shared.clear();
    if (!(await runRoot(vm, PLAIN, 'checking the mounts', log)))
      throw new Error("the Linux box couldn't set up its users and mounts");
    const mounted = await runRoot(vm, layerScript(layers, distro ? 1 : 0), 'layers', log);
    const probe =
      data && lock.held ? await vm.exec('mountpoint', ['-q', DATA]).catch(() => ({})) : {};
    info.data = probe.exitCode === 0 ? DATA : null;
    return { shared, layers: mounted ? layerMounts(layers) : {}, data: info.data };
  }

  async function boot() {
    const began = now();
    info.state = 'booting';
    const unkernel = await load();
    const lock = data
      ? await holdLock(locks, `slicc-linux:${data}`)
      : { held: false, release() {} };
    const backend = wired && !worker ? sevenBackend({ dial }) : null;
    const vm = await createVm(unkernel, lock, backend);
    const prepared = await prepare(vm, lock);
    const shell = await argv0Shell(vm);
    const net = wired ? await connect(vm, Boolean(backend)) : 'off';
    const target = { vm, ...prepared, shell, net, env: envOf(net) };
    await setup(vm, target);
    void vm.exited.then(() => {
      if (current === target) {
        started = null;
        current = null;
        info.state = 'off';
      }
      backend?.close();
      lock.release();
    });
    current = target;
    info.state = 'ready';
    info.bootMs = Math.round(now() - began);
    return target;
  }

  return {
    info,
    name,
    layers: layers.map((layer) => layer.id),
    get running() {
      return current !== null;
    },
    start() {
      started ??= boot().catch((error) => {
        started = null;
        info.state = 'failed';
        info.error = error?.message ?? String(error);
        throw error;
      });
      return started;
    },
    async stop() {
      const booting = started;
      started = null;
      const target = current ?? (await booting?.catch(() => null));
      current = null;
      info.state = 'off';
      target?.vm.stop();
    },
  };
}
