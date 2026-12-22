import { explain, explainMismatch, matches, PACKAGES } from '@ai-ecoverse/slicc-runtime/explain';

export const UNKERNEL = '@ai-ecoverse/wasm-unkernel';
export const SELF = '@ai-ecoverse/slicc-linux';
export const IMAGES = { alpine: 'slicc-alpine', debian: 'slicc-debian' };
export const BOX64 = 'slicc-box64';
export const ENGINE = {
  package: UNKERNEL,
  label: 'Linux kernel (wasm-unkernel)',
};
const ROOT_OF = { musl: 'alpine', glibc: 'debian' };

const manifestOf = (row) => row?.manifest ?? row?.package ?? row;
const nameOf = (row) => row?.name ?? manifestOf(row)?.name;
const versionOf = (row) => row?.version ?? manifestOf(row)?.version;
const sliccOf = (row) => ({ ...(manifestOf(row)?.slicc ?? {}), ...pick(row) });
const pick = (row) =>
  Object.fromEntries(
    ['rootfs', 'layer', 'unkernel'].filter((key) => row?.[key]).map((key) => [key, row[key]])
  );

export const KNOWN = [
  UNKERNEL,
  '@ai-ecoverse/slicc-alpine',
  '@ai-ecoverse/slicc-debian',
  '@ai-ecoverse/slicc-box64',
  '@ai-ecoverse/wine64-fs',
  '@ai-ecoverse/unkernel-pam-slicc',
];

export async function probe(files, names = KNOWN, fetcher = globalThis.fetch) {
  const found = await Promise.all(
    names.map(async (name) => {
      const response = await fetcher(files(name, 'package.json')).catch(() => null);
      if (!response?.ok) return null;
      return response.json().catch(() => null);
    })
  );
  return found.filter((manifest) => manifest?.name);
}

export function merged(listed, probed) {
  const byName = new Map();
  for (const row of [...probed, ...listed]) {
    const name = nameOf(row);
    if (typeof name !== 'string') continue;
    const before = byName.get(name);
    byName.set(
      name,
      before
        ? {
            name,
            version: versionOf(row) ?? versionOf(before),
            slicc: { ...sliccOf(before), ...sliccOf(row) },
          }
        : row
    );
  }
  return [...byName.values()];
}

export function inventory(rows = []) {
  const out = { unkernel: null, rootfs: {}, layers: {}, names: [] };
  for (const row of rows) {
    const name = nameOf(row);
    if (typeof name !== 'string') continue;
    out.names.push(name);
    const slicc = sliccOf(row);
    const version = versionOf(row);
    if (name === UNKERNEL) out.unkernel = { pkg: name, name, version, ...(slicc.unkernel ?? {}) };
    if (slicc.rootfs?.distro && slicc.rootfs.image)
      out.rootfs[slicc.rootfs.distro] = {
        pkg: name,
        name,
        version,
        ...slicc.rootfs,
      };
    if (slicc.layer?.id && slicc.layer.image)
      out.layers[slicc.layer.id] = {
        pkg: name,
        name,
        version,
        binds: {},
        requires: [],
        ...slicc.layer,
      };
  }
  return out;
}

export function layersFor(distro, layers) {
  return Object.values(layers)
    .filter((layer) => (layer.rootfs ?? distro) === distro)
    .filter((layer) => layer.requires.every((id) => layers[id]))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function present(installed) {
  return [...installed.names, SELF];
}

function needs(installed, wanted) {
  return { refusal: { needs: wanted, installed: present(installed) } };
}

function distroOf(installed, distro, extra = []) {
  const image = installed.rootfs[distro];
  const missing = [...(image ? [] : [IMAGES[distro]]), ...extra];
  if (missing.length) return needs(installed, ['slicc-linux', IMAGES[distro], ...extra]);
  if (!matches(image, installed.unkernel))
    return { mismatch: { image, engine: installed.unkernel } };
  return { distro };
}

function staticDistro(running, settings, installed) {
  const live = ['alpine', 'debian'].find((name) => running.has(name));
  if (live) return live;
  if (running.has('none')) return 'none';
  const wanted = settings.static ?? 'none';
  return wanted !== 'none' && installed.rootfs[wanted] ? wanted : 'none';
}

export function bareDistro(running, settings, installed) {
  const live = ['alpine', 'debian', 'none'].find((name) => running.has(name));
  if (live) return live;
  const wanted = settings.distro ?? 'alpine';
  if (installed.rootfs[wanted]) return wanted;
  return ['alpine', 'debian'].find((name) => installed.rootfs[name]) ?? 'none';
}

export function choose(info, installed, { running = new Set(), settings = {} } = {}) {
  if (!installed.unkernel) return { engine: true };
  if (!info) {
    const bare = bareDistro(running, settings, installed);
    return bare === 'none' ? { distro: bare } : distroOf(installed, bare);
  }
  if (info.format !== 'elf') return { refusal: {} };
  if (info.machine === 'x86_64' && info.bits === 64) {
    const box64 = installed.layers.box64 ? [] : [BOX64];
    const found = distroOf(installed, 'debian', box64);
    return found.distro ? { ...found, box64: true } : found;
  }
  if (info.machine !== 'aarch64' || info.bits !== 64) return { refusal: {} };
  if (info.linking === 'dynamic') {
    const distro = ROOT_OF[info.libc];
    return distro ? distroOf(installed, distro) : { refusal: {} };
  }
  const distro = staticDistro(running, settings, installed);
  return distro === 'none' ? { distro } : distroOf(installed, distro);
}

const newer = (a, b) => String(a).localeCompare(String(b), 'en', { numeric: true }) > 0;

function mismatched(argv0, { image, engine }) {
  const [what] = explainMismatch({ argv0, image, engine }).split('\n');
  const row = `Install / Update → Optional packages → ${PACKAGES[IMAGES[image.distro]].label}`;
  const add = `pnpm add -g ${image.name}@${engine.version}`;
  const advice = newer(image.version, engine.version)
    ? [
        `  To go back to the image that fits: ${row} → Remove, then: ${add}`,
        `  Or update Linux in Install / Update: a newer ${SELF} may fit the newer image.`,
      ]
    : [`  To get the image that fits: ${row} → Update, or: ${add}`];
  return [what, ...advice, ''].join('\n');
}

export function messageOf(choice, context) {
  return explained(choice, context) ?? `${context.argv0}: the Linux box can't run this program\n`;
}

function explained(choice, { argv0, info, installed }) {
  if (choice.engine)
    return explain({
      argv0,
      info,
      needs: ['slicc-linux', ENGINE],
      installed: present(installed),
    });
  if (choice.mismatch) return mismatched(argv0, choice.mismatch);
  if (choice.refusal?.needs)
    return explain({
      argv0,
      info,
      needs: choice.refusal.needs,
      installed: choice.refusal.installed,
    });
  return explain({ argv0, info, installed: present(installed) });
}
