import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { place, sh } from './boxes.mjs';
import { launch } from './chrome.mjs';
import { actPackage, catalogOf, row, seven } from './runtimes.mjs';

const { PROBE_FROM, PROBE_FROM_IMAGE, PROBE_FIXTURES } = process.env;
const NAMES = ['slicc-linux', 'slicc-alpine', 'slicc-debian', 'slicc-box64'];
const chrome = await launch({ tools: false, intercept: [] });
after(() => chrome.close());

test('seven updates from the last release to the published packages, from the real npm', async (t) => {
  await catalogOf(
    chrome,
    NAMES.map((name) => `@ai-ecoverse/${name}`)
  );
  const page = await seven(chrome, t);
  for (const name of ['elf-musl', 'elf-glibc', 'elf-x86-64'])
    await place(page, `/home/${name}`, readFileSync(join(PROBE_FIXTURES, name)));
  await sh(page, 'chmod 755 /home/elf-*');
  const run = async (what, script) => {
    const done = await sh(page, script);
    console.log(`PROBE ${what}\n${done.stdout}${done.stderr}`);
    return done;
  };
  const add = async (id, name, version) => {
    const done = await sh(page, `pnpm add -g @ai-ecoverse/${name}@${version} 2>&1`, '/root');
    assert.equal(done.status, 0, done.stdout);
    await page.within(
      120000,
      (id, want) =>
        document
          .querySelector('slicc-app')
          .model.updates.packages()
          .some((item) => item.id === id && item.version === want) || null,
      id,
      version
    );
  };
  const act = async (id, action) => {
    const began = Date.now();
    const said = await actPackage(page, id, action);
    const { version, offered, log } = await row(page, id);
    console.log(
      `PROBE ${action} ${id}: ${said}, ${version} (offered ${offered}), ${Date.now() - began} ms`
    );
    assert.equal(said, 'ok', log);
  };
  await add('linux', 'slicc-linux', PROBE_FROM);
  await add('alpine', 'slicc-alpine', PROBE_FROM_IMAGE);
  const before = await run(
    'before',
    './elf-musl hello; linux sh -c "echo kept > /etc/kept; sync"; linux uname -r'
  );
  assert.match(before.stdout, /^hello from aarch64 linux/);
  await act('alpine', 'update');
  await run('new image, old kernel', './elf-musl hello; echo "status=$?"');
  await act('linux', 'update');
  const now = await run('after', './elf-musl hello; linux cat /etc/kept; linux uname -r');
  assert.match(now.stdout, /^hello from aarch64 linux, 1 args\nkept\n/);
  await act('debian', 'install');
  await act('box64', 'install');
  const more = await run('debian', './elf-glibc hello; ./elf-x86-64 hello');
  assert.equal(
    more.stdout,
    'hello from aarch64 linux, 1 args\nhello from x86-64 linux, 1 args\n',
    more.stderr
  );
  const status = await page.evaluate(() =>
    document
      .querySelector('slicc-app')
      .model.updates.packages()
      .map(({ id, version }) => `${id} ${version}`)
  );
  console.log(`PROBE installed ${status.join(', ')}`);
  await run(
    'kernel',
    'cat /opt/slicc/runtimes/node_modules/@ai-ecoverse/wasm-unkernel/package.json'
  );
});
