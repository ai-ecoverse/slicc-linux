import { activateRuntime } from '@ai-ecoverse/slicc-runtime/page';
import { createLinux } from './linux.js';
import { guestApi, runner } from './run.js';

export const FACADE = 'linux';

const state = { linux: null, waiters: [] };

function activated() {
  if (state.linux) return Promise.resolve(state.linux);
  return new Promise((resolve) => state.waiters.push(resolve));
}

export const importer = (url) => import(/* @vite-ignore */ String(url));

export async function activate(host, { load = importer, scope = globalThis } = {}) {
  const linux = createLinux(host, { load, scope });
  const page = await activateRuntime(host, {
    facade: FACADE,
    run: runner(linux),
    stop: async () => {
      if (state.linux === linux) state.linux = null;
      await linux.stop();
    },
  });
  state.linux = linux;
  for (const wake of state.waiters.splice(0)) wake(linux);
  return page;
}

export async function guest({ distro = 'debian', box64 = false, layers = [] } = {}) {
  const linux = await activated();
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
  const picked = await linux.pick(request);
  if (picked.refused) throw Object.assign(new Error(picked.refused), { code: 126 });
  const { installed } = picked;
  const absent = wanted.filter((id) => !installed.layers[id]);
  if (absent.length)
    throw Object.assign(new Error(`linux: the layers ${absent.join(', ')} aren't installed\n`), {
      code: 126,
      layers: absent,
    });
  const box = await linux.boxFor(distro, installed);
  const target = await box.start();
  return guestApi(linux, box, target, distro);
}

function libcOf(distro) {
  return distro === 'alpine' ? 'musl' : 'glibc';
}
