import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from 'node:process';
import { test } from 'node:test';
import { advised, complete, ENGINE } from './packages.mjs';

function setting(t, name, value) {
  const was = env[name];
  const set = (to) => {
    if (to === undefined) delete env[name];
    else env[name] = to;
  };
  t.after(() => set(was));
  set(value);
}

async function emptyRegistry(t) {
  const server = createServer((_, res) => res.writeHead(404).end('{}'));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  setting(t, 'npm_config_registry', `http://127.0.0.1:${server.address().port}/`);
}

test('a package npm does not have fails the run in CI and is left out elsewhere', async (t) => {
  await emptyRegistry(t);
  setting(t, 'CI', 'true');
  await assert.rejects(advised(ENGINE, '0.0.1-404'), /^Error: @ai-ecoverse\/wasm-unkernel: .*404/s);
  delete env.CI;
  assert.equal(await advised(ENGINE, '0.0.1-404'), null);
});

test('a package without its payload fails the run in CI and is left out elsewhere', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-linux-payload-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  setting(t, 'CI', 'true');
  assert.throws(() => complete(ENGINE, dir), {
    message: '@ai-ecoverse/wasm-unkernel: the package has no dist/web.mjs',
  });
  delete env.CI;
  assert.equal(complete(ENGINE, dir), null);
  await mkdir(join(dir, 'dist'));
  await writeFile(join(dir, 'dist/web.mjs'), '');
  assert.equal(complete(ENGINE, dir), dir);
});
