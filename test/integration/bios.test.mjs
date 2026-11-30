import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { BOX64, DEBIAN, ENGINE, listFiles, packages, root, SELF } from './packages.mjs';

const BIOS = process.env.SLICC_BIOS_DIR;
const KERNEL = process.env.SLICC_KERNEL_TARBALL;
const SKIP =
  (!BIOS && 'needs SLICC_BIOS_DIR, a slicc-bios checkout that hosts runtimes') ||
  (!KERNEL && 'needs SLICC_KERNEL_TARBALL, a slicc-kernel with binfmt rules');
const RUNTIMES = '/opt/slicc/runtimes/node_modules';
const FIXTURES = join(root, 'test/integration/fixtures/elf');

let chrome;
let bios;
let dirs;

const from = (path) => import(pathToFileURL(join(BIOS, 'test/integration', path)).href);

before(async () => {
  if (SKIP) return;
  dirs = await packages();
  bios = {
    ...(await from('bios.mjs')),
    ...(await from('boxes.mjs')),
    ...(await from('chrome.mjs')),
  };
  chrome = await bios.launch({ tools: false });
});

after(() => chrome?.close());

function stage(names) {
  const files = [];
  for (const name of names) {
    if (!dirs[name]) continue;
    for (const rel of listFiles(dirs[name])) {
      const url = `/test-runtimes/${name}/${rel}`;
      chrome.overrides.set(url, readFileSync(join(dirs[name], rel)));
      files.push([url, `${RUNTIMES}/${name}/${rel}`]);
    }
  }
  return files;
}

async function seven(t, names) {
  const page = await chrome.page(t);
  await page.init(bios.debug);
  await bios.patchedKernel(chrome);
  await bios.boot(page);
  const files = stage([SELF, ...names]);
  const status = await page.evaluate(async (files) => {
    const installer = await globalThis.sliccInstallerClient();
    for (const [url, path] of files) {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`${url}: ${response.status}`);
      await installer.fs.mkdir(path.slice(0, path.lastIndexOf('/')));
      await installer.fs.writeFile(path, new Uint8Array(await response.arrayBuffer()));
    }
    await globalThis.sliccRuntimes.refresh();
    return globalThis.sliccRuntimes.status();
  }, files);
  assert.deepEqual(status.errors, {});
  assert.ok(status.active[SELF], JSON.stringify(status));
  for (const name of ['elf-static', 'elf-glibc', 'elf-x86-64'])
    await bios.place(page, `/home/${name}`, readFileSync(join(FIXTURES, name)));
  const chmod = await bios.sh(page, 'chmod 755 elf-static elf-glibc elf-x86-64');
  assert.equal(chmod.status, 0, chmod.stderr);
  return page;
}

test('in seven, the installed runtime wins the binfmt rules and says what is missing', {
  skip: SKIP,
}, async (t) => {
  const page = await seven(t, [ENGINE]);
  const rule = await bios.sh(page, 'cat /proc/sys/fs/binfmt_misc/elf-aarch64');
  assert.match(rule.stdout, new RegExp(`^package ${RUNTIMES}/${SELF}$`, 'm'));
  const ran = await bios.sh(page, './elf-static hello a; echo hi | ./elf-static cat');
  assert.equal(ran.stdout, 'hello from aarch64 linux, 2 args\nhi\n', ran.stderr);
  const glibc = await bios.sh(page, './elf-glibc');
  assert.equal(glibc.status, 126);
  assert.match(glibc.stderr, /pnpm add -g @ai-ecoverse\/slicc-debian/);
});

test('in seven, glibc and x86-64 programs run in the Debian box', { skip: SKIP }, async (t) => {
  if (!dirs[DEBIAN] || !dirs[BOX64])
    return t.skip('needs slicc-debian and slicc-box64 (SLICC_LINUX_PACKAGES)');
  const page = await seven(t, [ENGINE, DEBIAN, BOX64]);
  const ran = await bios.sh(
    page,
    './elf-glibc hello; ./elf-x86-64 hello; ./elf-x86-64 exit 4; echo "status=$?"'
  );
  assert.equal(
    ran.stdout,
    'hello from aarch64 linux, 1 args\nhello from x86-64 linux, 1 args\nstatus=4\n',
    ran.stderr
  );
});
