import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { appendFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const root = resolve(import.meta.dirname, '../..');
export const cache = join(root, 'node_modules/.cache/slicc-linux');
export const SELF = '@ai-ecoverse/slicc-linux';
export const ENGINE = '@ai-ecoverse/wasm-unkernel';
export const ALPINE = '@ai-ecoverse/slicc-alpine';
export const DEBIAN = '@ai-ecoverse/slicc-debian';
export const BOX64 = '@ai-ecoverse/slicc-box64';
export const PAM = '@ai-ecoverse/unkernel-pam-slicc';
export const PACKAGES = [ENGINE, ALPINE, DEBIAN, BOX64, PAM];
export const PAYLOAD = {
  [ENGINE]: 'dist/web.mjs',
  [ALPINE]: 'rootfs/alpine.erofs',
  [DEBIAN]: 'rootfs/debian.erofs',
  [BOX64]: 'layer/box64.erofs',
  [PAM]: 'lib/aarch64-linux-gnu/security/pam_slicc.so',
};

const PINNED = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).dependencies[ENGINE];
const VERSIONS = { [ENGINE]: PINNED };
const IMAGES = [ALPINE, DEBIAN];

const packed = (stdout) => {
  const out = JSON.parse(stdout);
  return (Array.isArray(out) ? out[0] : Object.values(out)[0]).filename;
};
const short = (name) => name.replace(/^@ai-ecoverse\//, 'ai-ecoverse-');

function tarballOf(name, dirs) {
  for (const dir of String(dirs ?? '').split(delimiter)) {
    const found = tarballIn(name, dir);
    if (found) return found;
  }
  return null;
}

function tarballIn(name, dir) {
  if (!dir || !existsSync(dir)) return null;
  const found = readdirSync(dir)
    .filter((file) => file.startsWith(`${short(name)}-`) && file.endsWith('.tgz'))
    .sort();
  return found.length ? join(dir, found.at(-1)) : null;
}

async function unpack(tarball, name) {
  const out = join(cache, name);
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  await run('tar', ['-xzf', tarball, '-C', out, '--strip-components=1']);
  return out;
}

async function pack() {
  const dir = join(cache, 'pack');
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const { stdout } = await run('npm', ['pack', '--json', '--pack-destination', dir], { cwd: root });
  return join(dir, packed(stdout));
}

export const releaseOf = (version) => version.replace(/-\d+$/, '');

async function newestOf(name, version) {
  const { stdout } = await run('npm', ['view', name, 'versions', '--json']);
  const revision = (one) => Number(one.slice(one.lastIndexOf('-') + 1));
  return [JSON.parse(stdout)]
    .flat()
    .filter((one) => /-\d+$/.test(one) && releaseOf(one) === releaseOf(version))
    .sort((a, b) => revision(a) - revision(b))
    .at(-1);
}

function missing(name, why, cause) {
  if (process.env.CI) throw new Error(`${name}: ${why}`, { cause });
  return null;
}

export function complete(name, dir) {
  if (existsSync(join(dir, PAYLOAD[name]))) return dir;
  return missing(name, `the package has no ${PAYLOAD[name]}`);
}

async function fromRegistry(name, wanted = VERSIONS[name]) {
  const dir = join(cache, 'registry');
  await mkdir(dir, { recursive: true });
  try {
    const version = wanted ?? (await run('npm', ['view', name, 'version'])).stdout.trim();
    if (!version || version === '0.0.0') throw new Error('no release on npm');
    const known = join(dir, `${short(name)}-${version}.tgz`);
    if (existsSync(known)) return known;
    const { stdout } = await run('npm', [
      'pack',
      `${name}@${version}`,
      '--json',
      '--pack-destination',
      dir,
    ]);
    return join(dir, packed(stdout));
  } catch (error) {
    return missing(name, error.message, error);
  }
}

async function latest(name) {
  if (!IMAGES.includes(name)) return fromRegistry(name);
  return fromRegistry(name, await newestOf(name, PINNED).catch(() => PINNED));
}

export async function advised(name, version) {
  const tarball = await fromRegistry(name, version);
  return tarball ? unpack(tarball, `advised/${name}`) : null;
}

export async function packages({ from = process.env.SLICC_LINUX_PACKAGES } = {}) {
  const dirs = { [SELF]: await unpack(await pack(), SELF) };
  for (const name of PACKAGES) {
    const tarball = tarballOf(name, from) ?? (await latest(name));
    if (!tarball) continue;
    const dir = complete(name, await unpack(tarball, name));
    if (dir) dirs[name] = dir;
  }
  return dirs;
}

export async function lastRelease() {
  const into = async (name, version) => unpack(await fromRegistry(name, version), `last/${name}`);
  const own = await into(SELF);
  const { dependencies } = JSON.parse(readFileSync(join(own, 'package.json'), 'utf8'));
  const version = dependencies[ENGINE];
  return {
    [SELF]: own,
    [ENGINE]: await into(ENGINE, version),
    [ALPINE]: await into(ALPINE, version),
  };
}

export function manifests(dirs) {
  return Object.fromEntries(
    Object.entries(dirs).map(([name, dir]) => [
      name,
      JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')),
    ])
  );
}

export function listFiles(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(dir, rel));
    else out.push(rel);
  }
  return out;
}

export async function sdkCopy(dir, version) {
  const out = join(cache, `sdk-${version}`);
  await rm(out, { recursive: true, force: true });
  await cp(dir, out, { recursive: true });
  const manifest = JSON.parse(await readFile(join(out, 'package.json'), 'utf8'));
  await writeFile(join(out, 'package.json'), JSON.stringify({ ...manifest, version }));
  for (const rel of listFiles(join(out, 'dist')).filter((name) => name.endsWith('.mjs')))
    await appendFile(
      join(out, 'dist', rel),
      `\n(globalThis.sliccSdk ??= []).push(${JSON.stringify(`${version} ${rel}`)});\n`
    );
  return out;
}

export async function unpackKernel(tarball) {
  return unpack(tarball, 'slicc-kernel');
}
