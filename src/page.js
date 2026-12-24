import { activateRuntime } from '@ai-ecoverse/slicc-runtime/page';
import { ownerOf } from './helpers.js';
import { createLinux } from './linux.js';
import { guestApi, runner, startBox } from './run.js';

export const FACADE = 'linux';

export const STATE = Symbol.for('@ai-ecoverse/slicc-linux/page');
export const WAIT_MS = 30000;

const shared = () => {
  globalThis[STATE] ??= { linux: null, waiters: [] };
  return globalThis[STATE];
};

function activated(waitMs) {
  const state = shared();
  if (state.linux) return Promise.resolve(state.linux);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.waiters = state.waiters.filter((wake) => wake !== done);
      reject(
        Object.assign(new Error("linux: the Linux runtime isn't active on this page\n"), {
          code: 126,
        })
      );
    }, waitMs);
    const done = (linux) => {
      clearTimeout(timer);
      resolve(linux);
    };
    state.waiters.push(done);
  });
}

export const importer = (url) => import(/* @vite-ignore */ String(url));

export async function activate(host, { load = importer, scope = globalThis } = {}) {
  const state = shared();
  const linux = createLinux(host, { load, scope });
  const serveFacade = (name, hook) =>
    host.serveFacade(
      name,
      async (stamp, about) => (await linux.helpers.take(stamp)) ?? hook(stamp, about)
    );
  const page = await activateRuntime(
    { serveFacade },
    {
      facade: FACADE,
      run: runner(linux),
      stop: async () => {
        if (state.linux === linux) state.linux = null;
        await linux.stop();
      },
    }
  );
  state.linux = linux;
  void linux.sweep();
  for (const wake of state.waiters.splice(0)) wake(linux);
  return page;
}

export async function guest({
  distro = 'debian',
  box64 = false,
  layers = [],
  stamp,
  waitMs = WAIT_MS,
} = {}) {
  const linux = await activated(waitMs);
  const owner = stamp === undefined ? null : ownerOf(stamp);
  const wanted = [...new Set([...(box64 ? ['box64'] : []), ...layers])];
  const info = {
    format: 'elf',
    machine: box64 ? 'x86_64' : 'aarch64',
    bits: 64,
  };
  const request = {
    argv0: 'linux',
    info: { ...info, linking: 'dynamic', libc: libcOf(distro) },
  };
  const picked = await linux.pick(request, owner);
  if (picked.refused) throw Object.assign(new Error(picked.refused), { code: 126 });
  const { installed } = picked;
  const absent = wanted.filter((id) => !installed.layers[id]);
  if (absent.length)
    throw Object.assign(new Error(`linux: the layers ${absent.join(', ')} aren't installed\n`), {
      code: 126,
      layers: absent,
    });
  const box = await linux.boxFor(distro, installed, owner);
  const target = await linux.hold(distro, owner, () => startBox(box, 'linux'));
  return guestApi(linux, box, target, distro, owner);
}

function libcOf(distro) {
  return distro === 'alpine' ? 'musl' : 'glibc';
}
