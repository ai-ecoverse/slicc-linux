import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';

const { PROBE_FROM } = process.env;
const root = join(import.meta.dirname, '../..');
const NODE = 'node --test --test-reporter=spec --test-timeout=1200000';
let dir;

const sh = (script) =>
  new Promise((resolve) => {
    const env = { ...process.env, NODE_OPTIONS: '' };
    for (const name of Object.keys(env))
      if (name.startsWith('SLICC_TEST_') || name === 'NODE_TEST_CONTEXT') delete env[name];
    const child = spawn('bash', ['-c', `set -e\n${script}`], {
      cwd: dir,
      env: { ...env, PATH: `${dir}/node26/node_modules/.bin:${env.PATH}` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => {
        out += chunk;
        process.stdout.write(chunk);
      });
    child.on('close', (status) => resolve({ status, out }));
  });

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'probe-'));
  const done = await sh(`
    npm i --prefix node26 node@26 >/dev/null 2>&1
    for repo in slicc-bios slicc-windows; do
      git clone -q --depth 1 https://github.com/ai-ecoverse/$repo.git
      (cd $repo && npm ci --ignore-scripts 2>&1 | tail -1)
    done
    (cd slicc-windows && npm run build)
    mkdir packs
    cd packs
    pin=$(npm view @ai-ecoverse/slicc-linux dependencies --json | node -p 'JSON.parse(require("fs").readFileSync(0))["@ai-ecoverse/wasm-unkernel"]')
    npm pack @ai-ecoverse/slicc-linux @ai-ecoverse/wasm-unkernel@$pin @ai-ecoverse/slicc-debian @ai-ecoverse/slicc-alpine @ai-ecoverse/slicc-box64 @ai-ecoverse/wine64-fs >/dev/null 2>&1
    for file in *.tgz; do
      echo "PROBE $file $(sha256sum < $file | cut -c1-64)"
      tar -xzOf $file package/package.json | node -p 'const m = JSON.parse(require("fs").readFileSync(0)); "PROBE   " + JSON.stringify({ version: m.version, dependencies: m.dependencies, rootfs: m.slicc?.rootfs, unkernel: m.slicc?.unkernel })'
    done
    git -C ../slicc-bios log -1 --format='PROBE slicc-bios %h %cI'
    git -C ../slicc-windows log -1 --format='PROBE slicc-windows %h %cI'
  `);
  assert.equal(done.status, 0);
});

test('seven updates from the real npm', { timeout: 1500000 }, async () => {
  copyFileSync(
    join(import.meta.dirname, 'probe/update.mjs'),
    join(dir, 'slicc-bios/test/integration/published.test.mjs')
  );
  const ran = await sh(`
    export PROBE_FIXTURES=${root}/test/integration/fixtures/elf
    export PROBE_FROM_IMAGE=$(npm view @ai-ecoverse/slicc-linux@${PROBE_FROM} dependencies --json | node -p 'JSON.parse(require("fs").readFileSync(0))["@ai-ecoverse/wasm-unkernel"]')
    echo "PROBE from slicc-linux ${PROBE_FROM} and slicc-alpine $PROBE_FROM_IMAGE"
    cd slicc-bios
    ${NODE} --test-global-setup=test/integration/global.mjs test/integration/published.test.mjs
  `);
  assert.equal(ran.status, 0);
});

test('slicc-windows runs a 64-bit program', { timeout: 1500000 }, async () => {
  const ran = await sh(`
    cd slicc-windows
    SLICC_LINUX_TARBALLS=${dir}/packs ${NODE} test/integration/win64.test.mjs
  `);
  assert.equal(ran.status, 0);
});

test('slicc-windows runs a 64-bit program in seven', { timeout: 1500000 }, async () => {
  const ran = await sh(`
    (cd packs && npm pack @ai-ecoverse/slicc-kernel@$(node -p "require('../slicc-bios/package.json').devDependencies['@ai-ecoverse/slicc-kernel']") >/dev/null 2>&1)
    cd slicc-bios
    SLICC_BIOS_DIR=$PWD SLICC_KERNEL_TARBALL=$(ls ${dir}/packs/*slicc-kernel*.tgz) SLICC_LINUX_TARBALLS=${dir}/packs ${NODE} --test-name-pattern='win64' --test-global-setup=test/integration/global.mjs ${dir}/slicc-windows/test/integration/bios.test.mjs
  `);
  assert.equal(ran.status, 0);
});
