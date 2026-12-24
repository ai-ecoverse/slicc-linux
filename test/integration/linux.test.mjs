import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { launch } from '@ai-ecoverse/slicc-shared-web/harness';
import {
  ALPINE,
  advised,
  BOX64,
  cache,
  DEBIAN,
  ENGINE,
  lastRelease,
  listFiles,
  manifests,
  PAM,
  packages,
  releaseOf,
  root,
  SELF,
  sdkCopy,
  unpackKernel,
} from './packages.mjs';
import { packageServer } from './serve.mjs';

const TOOLS = [
  '@ai-ecoverse/wasm-bash',
  '@ai-ecoverse/wasm-coreutils',
  '@ai-ecoverse/wasm-tls-engine',
];
const KERNEL = process.env.SLICC_KERNEL_TARBALL;
const FIXTURES = ['elf-static', 'elf-musl', 'elf-glibc', 'elf-x86-64'];

let dirs;
let server;
let chrome;
let packed;

before(async () => {
  dirs = await packages();
  packed = manifests(dirs);
  server = await packageServer(dirs);
  const kernel = KERNEL ? await unpackKernel(KERNEL) : null;
  chrome = await launch({
    roots: [
      ...(kernel ? [['/node_modules/@ai-ecoverse/slicc-kernel/', kernel]] : []),
      ['/node_modules/', join(root, 'node_modules/')],
      ['/fixtures/', join(root, 'test/integration/fixtures/elf/')],
      ['/self/', join(cache, SELF)],
      ['/', join(root, 'test/integration/page/')],
    ],
    isolated: true,
    coverage: [],
    persistent: true,
    intercept: ['https://registry.npmjs.org/'],
    timeout: 120000,
    stallAfter: 120000,
  });
});

after(async () => {
  await chrome?.close();
  await server?.close();
});

function seedFiles() {
  const files = [];
  for (const name of TOOLS)
    for (const rel of listFiles(join(root, 'node_modules', name)))
      files.push([`/node_modules/${name}/${rel}`, `/node_modules/${name}/${rel}`]);
  for (const rel of listFiles(dirs[SELF]))
    files.push([`/self/${rel}`, `/opt/slicc/runtimes/node_modules/${SELF}/${rel}`]);
  for (const name of FIXTURES) files.push([`/fixtures/${name}`, `/home/t/${name}`, 0o755]);
  return files;
}

function rowOf(name, manifest = packed[name]) {
  const slicc = manifest.slicc ?? {};
  return {
    name,
    version: manifest.version,
    dir: `/opt/slicc/runtimes/node_modules/${name}`,
    ...Object.fromEntries(
      ['runtime', 'rootfs', 'layer', 'unkernel']
        .filter((key) => slicc[key])
        .map((key) => [key, slicc[key]])
    ),
  };
}

async function boot(t, names, options = {}, rows = (list) => list, base = server.url, query = '') {
  const installed = [SELF, ...names.filter((name) => dirs[name])];
  const page = await chrome.page(t);
  await page.goto('/index.html');
  await page.until(() => document.title === 'ready');
  await page.evaluate((config) => globalThis.sliccBoot(config), {
    base,
    files: seedFiles(),
    installed,
    runtimes: rows(installed.map((name) => rowOf(name))),
    options,
    page: `${base}${SELF}/dist/page.js${query}`,
  });
  return {
    page,
    sh: (script, opts) => page.evaluate((s, o) => globalThis.sliccSh(s, o), script, opts ?? {}),
  };
}

const imageOf = (version, abi) => (rows) =>
  rows.map((row) => (row.rootfs ? { ...row, version, rootfs: { ...row.rootfs, abi } } : row));

const skipWithout = (...names) => {
  const absent = names.filter((name) => !dirs?.[name]);
  return absent.length ? `needs ${absent.join(', ')} (SLICC_LINUX_PACKAGES)` : false;
};

describe('missing pieces', () => {
  test('without wasm-unkernel, linux names what to install and exits 126', async (t) => {
    const { sh } = await boot(t, []);
    const done = await sh('linux ./elf-static; echo "status=$?"');
    assert.match(done.stdout, /status=126/);
    assert.match(
      done.stderr,
      /^\.\/elf-static: a Linux program \(ELF 64-bit aarch64, static\)\. Seven can run it with/m
    );
    assert.match(done.stderr, /pnpm add -g @ai-ecoverse\/wasm-unkernel/);
  });

  test('a musl program without slicc-alpine asks for the Alpine image', async (t) => {
    if (skipWithout(ENGINE)) return t.skip(skipWithout(ENGINE));
    const { sh } = await boot(t, [ENGINE]);
    const done = await sh('linux ./elf-musl; echo "status=$?"');
    assert.match(done.stdout, /status=126/);
    assert.match(done.stderr, /a Linux program \(ELF 64-bit aarch64, dynamic, musl\)/);
    assert.match(done.stderr, /pnpm add -g @ai-ecoverse\/slicc-alpine/);
    assert.doesNotMatch(done.stderr, /slicc-debian/);
  });

  test('an x86-64 program without Debian and box64 asks for both', async (t) => {
    if (skipWithout(ENGINE)) return t.skip(skipWithout(ENGINE));
    const { sh } = await boot(t, [ENGINE, ALPINE]);
    const done = await sh('linux ./elf-x86-64; echo "status=$?"');
    assert.match(done.stdout, /status=126/);
    assert.match(done.stderr, /ELF 64-bit x86-64/);
    assert.match(done.stderr, /pnpm add -g @ai-ecoverse\/slicc-debian/);
    assert.match(done.stderr, /pnpm add -g @ai-ecoverse\/slicc-box64/);
  });

  test('a file that is not ELF is refused by linux-binfmt', async (t) => {
    const { sh } = await boot(t, []);
    const done = await sh(
      'printf "#!/bin/sh\\n" > s.sh; linux --binfmt ./s.sh ./s.sh; echo "status=$?"'
    );
    assert.match(done.stdout, /status=126/);
    assert.match(done.stderr, /linux: \.\/s\.sh: not an ELF file/);
  });
});

describe('a static aarch64 program without a root image', () => {
  test('runs, keeps stdout, stderr, exit codes and pipes apart', async (t) => {
    if (skipWithout(ENGINE)) return t.skip(skipWithout(ENGINE));
    const { sh } = await boot(t, [ENGINE]);
    const cold = await sh('linux ./elf-static hello a b');
    assert.equal(cold.status, 0, cold.stderr);
    assert.equal(cold.stdout, 'hello from aarch64 linux, 3 args\n');
    const warm = await sh('linux ./elf-static hello');
    t.diagnostic(`cold ${cold.ms} ms, warm ${warm.ms} ms`);
    const split = await sh('linux ./elf-static stderr 2>err.txt; echo "status=$?"; cat err.txt');
    assert.equal(split.stdout, 'to stdout\nstatus=3\nto stderr\n');
    const piped = await sh('seq 1 20000 | linux ./elf-static cat | linux ./elf-static cat | wc -l');
    assert.equal(piped.stdout.trim(), '20000');
    const big = await sh('head -c 20000000 /dev/zero | linux ./elf-static cat | wc -c');
    assert.equal(big.stdout.trim(), '20000000', big.stderr);
    t.diagnostic(`20 MB through the ELF cat: ${big.ms} ms`);
    const args = await sh('linux ./elf-static args "a b" "" c');
    assert.equal(args.stdout, '0=./elf-static\n1=args\n2=a b\n3=\n4=c\n');
    const exit = await sh('linux ./elf-static exit 7; echo $?');
    assert.equal(exit.stdout, '7\n');
  });

  test('forwards SIGTERM and dies of the signals the guest dies of', async (t) => {
    if (skipWithout(ENGINE)) return t.skip(skipWithout(ENGINE));
    const { sh } = await boot(t, [ENGINE]);
    const killed = await sh('linux ./elf-static kill 15; echo "status=$?"');
    assert.match(killed.stdout, /status=143/);
    const trapped = await sh(
      'linux ./elf-static trap > out.txt & pid=$!; until [ -s out.txt ]; do sleep 0.1; done; kill -TERM $pid; wait $pid; echo "status=$?"; cat out.txt'
    );
    assert.match(trapped.stdout, /caught 15/);
    assert.match(trapped.stdout, /status=42/);
  });

  test('Ctrl-C on a terminal ends the guest program with 130', async (t) => {
    if (skipWithout(ENGINE)) return t.skip(skipWithout(ENGINE));
    const { page } = await boot(t, [ENGINE]);
    const id = await page.evaluate(() =>
      globalThis.sliccTerminal(
        'linux ./elf-static tty; linux ./elf-static sleep 60; echo "status=$?"'
      )
    );
    await page.until((i) => globalThis.sliccTerminalState(i).text.includes('sleeping'), id);
    const shown = await page.evaluate((i) => globalThis.sliccTerminalState(i).text, id);
    assert.match(shown, /tty=1 cols=90 rows=30/);
    await page.evaluate((i) => globalThis.sliccTerminalWrite(i, '\u0003'), id);
    await page.until((i) => /status=130/.test(globalThis.sliccTerminalState(i).text), id);
  });
});

describe('dynamic programs', () => {
  test('a musl program runs in the Alpine image', async (t) => {
    if (skipWithout(ENGINE, ALPINE)) return t.skip(skipWithout(ENGINE, ALPINE));
    const { sh } = await boot(t, [ENGINE, ALPINE]);
    const done = await sh('linux ./elf-musl hello x; linux ./elf-musl pwd; linux ./elf-musl ids');
    assert.equal(done.status, 0, done.stderr);
    assert.equal(done.stdout, 'hello from aarch64 linux, 2 args\n/home/t\nuid=0 gid=0\n');
    const os = await sh('linux cat /etc/os-release');
    assert.match(os.stdout, /Alpine/);
  });

  test('a program by name runs in an image, also after a static program', async (t) => {
    if (skipWithout(ENGINE, ALPINE)) return t.skip(skipWithout(ENGINE, ALPINE));
    const { sh } = await boot(t, [ENGINE, ALPINE]);
    const done = await sh('linux ./elf-static hello; linux sed -n s/^ID=//p /etc/os-release');
    assert.equal(done.stdout, 'hello from aarch64 linux, 1 args\nalpine\n', done.stderr);
  });

  test('a glibc program runs in the Debian image', async (t) => {
    if (skipWithout(ENGINE, DEBIAN)) return t.skip(skipWithout(ENGINE, DEBIAN));
    const { sh } = await boot(t, [ENGINE, DEBIAN]);
    const done = await sh('linux ./elf-glibc hello; echo hi | linux ./elf-glibc cat');
    assert.equal(done.status, 0, done.stderr);
    assert.equal(done.stdout, 'hello from aarch64 linux, 1 args\nhi\n');
  });

  test('an x86-64 program runs through box64 in the Debian image', async (t) => {
    const why = skipWithout(ENGINE, DEBIAN, BOX64);
    if (why) return t.skip(why);
    const { sh } = await boot(t, [ENGINE, DEBIAN, BOX64]);
    const done = await sh('linux ./elf-x86-64 hello a; echo hi | linux ./elf-x86-64 cat');
    assert.equal(done.status, 0, done.stderr);
    assert.equal(done.stdout, 'hello from x86-64 linux, 2 args\nhi\n');
    const args = await sh('linux ./elf-x86-64 args z');
    assert.equal(args.stdout, '0=./elf-x86-64\n1=args\n2=z\n');
  });
});

describe('binfmt', () => {
  test('ELF files run straight from bash, argv0 and pipes included', async (t) => {
    if (skipWithout(ENGINE)) return t.skip(skipWithout(ENGINE));
    const { sh } = await boot(t, [ENGINE]);
    const done = await sh(
      'cat /proc/sys/fs/binfmt_misc/elf-aarch64 >/dev/null && ./elf-static hello; ln -sf elf-static tool; ./tool args q; seq 1 500 | ./elf-static cat | wc -l; ./elf-static exit 9; echo "status=$?"'
    );
    assert.equal(
      done.stdout,
      'hello from aarch64 linux, 1 args\n0=./tool\n1=args\n2=q\n500\nstatus=9\n',
      done.stderr
    );
  });

  test('a missing image is reported for a direct exec too', async (t) => {
    if (skipWithout(ENGINE)) return t.skip(skipWithout(ENGINE));
    const { sh } = await boot(t, [ENGINE]);
    const done = await sh('./elf-glibc; echo "status=$?"');
    assert.match(done.stdout, /status=126/);
    assert.match(
      done.stderr,
      /^\.\/elf-glibc: a Linux program \(ELF 64-bit aarch64, dynamic, glibc\)/m
    );
    assert.match(done.stderr, /pnpm add -g @ai-ecoverse\/slicc-debian/);
  });

  test('x86-64 files run straight from bash through box64', async (t) => {
    const why = skipWithout(ENGINE, DEBIAN, BOX64);
    if (why) return t.skip(why);
    const { sh } = await boot(t, [ENGINE, DEBIAN, BOX64]);
    const done = await sh('./elf-x86-64 hello; echo abc | ./elf-x86-64 cat');
    assert.equal(done.stdout, 'hello from x86-64 linux, 1 args\nabc\n', done.stderr);
  });
});

describe('network and guest()', () => {
  test("a worker box reaches the web through seven's proxy and trusts seven's CA", async (t) => {
    const why = skipWithout(ENGINE, DEBIAN);
    if (why) return t.skip(why);
    const { sh } = await boot(t, [ENGINE, DEBIAN]);
    const http = await sh('linux curl -sS http://registry.npmjs.org/unkernel | head -c 200');
    assert.match(http.stdout, /"name":"unkernel"/, http.stderr);
    const https = await sh('linux curl -sS https://registry.npmjs.org/unkernel | head -c 200');
    assert.match(https.stdout, /"name":"unkernel"/, https.stderr);
    const issuer = await sh(
      "linux sh -c 'curl -sv -o /dev/null https://registry.npmjs.org/unkernel 2>&1 | grep -i issuer'"
    );
    assert.match(issuer.stdout, /issuer/i, issuer.stderr);
    assert.doesNotMatch(issuer.stdout, /DigiCert|Let's Encrypt|Google Trust|Sectigo/i);
    const ssh = await sh('linux curl -sS -m 5 telnet://example.com:22; echo "status=$?"');
    assert.doesNotMatch(ssh.stdout, /status=0/);
  });

  test('an inline box is transparent: no proxy variables, wget over http and https', async (t) => {
    if (skipWithout(ENGINE, ALPINE)) return t.skip(skipWithout(ENGINE, ALPINE));
    const { sh } = await boot(t, [ENGINE, ALPINE], { worker: false });
    const env = await sh('linux sh -c "env | grep -ci proxy"');
    assert.equal(env.stdout.trim(), '0');
    const http = await sh('linux wget -qO- http://registry.npmjs.org/unkernel | head -c 200');
    assert.match(http.stdout, /"name":"unkernel"/, http.stderr);
    const https = await sh('linux wget -qO- https://registry.npmjs.org/unkernel | head -c 200');
    assert.match(https.stdout, /"name":"unkernel"/, https.stderr);
  });

  test('guest() hands slicc-windows the Debian box with box64', async (t) => {
    const why = skipWithout(ENGINE, DEBIAN, BOX64);
    if (why) return t.skip(why);
    const { page } = await boot(t, [ENGINE, DEBIAN, BOX64]);
    const done = await page.evaluate(() =>
      globalThis.sliccGuest({ distro: 'debian', box64: true, script: 'id -un; box64 --version' })
    );
    assert.equal(done.exitCode, 0, done.stderr);
    assert.match(done.stdout, /^user\n/);
    assert.match(done.stdout, /Box64/i);
    assert.equal(done.layers.box64, '/run/slicc/layers/box64');
    const missing = await page.evaluate(() =>
      globalThis
        .sliccGuest({ distro: 'debian', layers: ['wine64'], script: 'true' })
        .catch((e) => ({ error: e.message, code: e.code }))
    );
    assert.equal(missing.code, 126);
    assert.match(missing.error, /wine64/);
  });
});

describe('sudo approvals', () => {
  test('guest sudo asks the host and runs only when approved', async (t) => {
    const why = skipWithout(ENGINE, DEBIAN, PAM);
    if (why) return t.skip(why);
    const { page } = await boot(t, [ENGINE, DEBIAN, PAM], { pam: true });
    const denied = await page.evaluate(() =>
      globalThis.sliccGuest({ distro: 'debian', script: 'sudo id -u; echo "status=$?"' })
    );
    assert.match(denied.stdout, /status=1/);
    assert.match(denied.stderr, /approval denied/);
    await page.evaluate(() => {
      globalThis.sliccAnswer = 'once';
    });
    const allowed = await page.evaluate(() =>
      globalThis.sliccGuest({ distro: 'debian', script: 'sudo id -u' })
    );
    assert.equal(allowed.stdout.trim(), '0', allowed.stderr);
    const asked = await page.evaluate(() => globalThis.sliccApprovals());
    assert.equal(asked.length, 2);
    assert.equal(asked[0].user, 'user');
  });
});

describe('files', () => {
  test('a file renamed in the guest keeps its mode in seven', async (t) => {
    if (skipWithout(ENGINE, ALPINE)) return t.skip(skipWithout(ENGINE, ALPINE));
    const { sh } = await boot(t, [ENGINE, ALPINE]);
    const done = await sh(
      "linux sh -c 'umask 077; echo a > n; mv n note; echo b > r; chmod 755 r; mv r run; echo c > p; chmod 644 p; mv p plain; mkdir d; mv d dir; ls -ld note run plain dir | cut -c1-10'; stat -c %a note run plain dir; touch n; stat -c %a n"
    );
    assert.equal(
      done.stdout,
      'drwx------\n-rw-------\n-rw-r--r--\n-rwxr-xr-x\n600\n755\n644\n700\n644\n',
      done.stderr
    );
  });

  for (const [name, image] of [
    ['Alpine', ALPINE],
    ['Debian', DEBIAN],
  ])
    test(`a deleted or renamed file stays usable while it is open, in ${name}`, async (t) => {
      if (skipWithout(ENGINE, image)) return t.skip(skipWithout(ENGINE, image));
      const { sh } = await boot(t, [ENGINE, image]);
      for (const user of ['root', 'cone']) {
        const done = await sh(
          "linux sh -c 'cd /tmp; exec 3>f 4<f; echo one >&3; rm f; echo two >&3; cat <&4; exec 3>g; mv g h; echo three >&3; exec 3>&-; cat h; rm h; ls f g h 2>/dev/null; echo old > f; exec 5<f; rm f; echo newer > f; rm f; cat <&5'; echo four > f; cat f; rm f",
          { user, cwd: '/tmp' }
        );
        assert.equal(done.stdout, 'one\ntwo\nthree\nold\nfour\n', `${user}: ${done.stderr}`);
      }
    });

  test('a file that root gives away in the guest is not user’s, also after a restart', async (t) => {
    if (skipWithout(ENGINE, DEBIAN)) return t.skip(skipWithout(ENGINE, DEBIAN));
    const { sh, page } = await boot(t, [ENGINE, DEBIAN]);
    const cone = { user: 'cone', cwd: '/tmp' };
    const given = await sh(
      "linux sh -c 'umask 077; echo mine > /tmp/given; chown _apt:root /tmp/given; stat -c %U:%G /tmp/given; setpriv --reuid=_apt cat /tmp/given; echo root > /opt/roots; chown user:user /opt/roots; chmod 660 /opt/roots'; stat -c '%U %a' /tmp/given /opt/roots",
      { cwd: '/tmp' }
    );
    assert.equal(given.stdout, '_apt:root\nmine\nroot 600\nroot 660\n', given.stderr);
    for (const restarted of [false, true]) {
      if (restarted) await page.evaluate(() => globalThis.sliccRestart());
      const read = await sh('linux sh -c "id -u; cat /tmp/given; cat /opt/roots"', cone);
      assert.equal(read.stdout, '1000\n', `restarted: ${restarted}`);
      assert.equal(read.stderr.match(/ermission denied/g)?.length, 2, read.stderr);
    }
  });

  test('apt-get installs a package in Debian', async (t) => {
    if (skipWithout(ENGINE, DEBIAN)) return t.skip(skipWithout(ENGINE, DEBIAN));
    const { sh } = await boot(t, [ENGINE, DEBIAN]);
    const done = await sh(
      `linux sh -c 'mkdir -p p/DEBIAN p/usr/bin; printf "Package: packed\\nVersion: 1\\nArchitecture: all\\nMaintainer: x <x@example.test>\\nDescription: x\\n" > p/DEBIAN/control; printf "#!/bin/sh\\necho packed\\n" > p/usr/bin/packed; chmod 755 p/usr/bin/packed; dpkg-deb -b p packed.deb >/dev/null && apt-get install -y ./packed.deb >/dev/null; packed'`
    );
    assert.equal(done.stdout, 'packed\n', done.stderr);
  });

  test('many new files in a row keep their modes in seven', async (t) => {
    if (skipWithout(ENGINE, ALPINE)) return t.skip(skipWithout(ENGINE, ALPINE));
    const { sh } = await boot(t, [ENGINE, ALPINE]);
    const done = await sh(
      "mkdir m; cd m; linux sh -c 'i=0; while [ $i -lt 60 ]; do echo a > n$i; chmod 755 n$i; mv n$i r$i; mkdir -m 700 d$i; i=$((i+1)); done'; stat -c %a r* | sort | uniq -c; stat -c %a d* | sort | uniq -c"
    );
    assert.equal(done.stdout.replaceAll(/ +/g, ' '), ' 60 755\n 60 700\n', done.stderr);
  });

  test("the guest shows a file's owner in seven", async (t) => {
    if (skipWithout(ENGINE, ALPINE)) return t.skip(skipWithout(ENGINE, ALPINE));
    const { sh } = await boot(t, [ENGINE, ALPINE]);
    const as = { user: 'cone', cwd: '/tmp' };
    const root = await sh("linux sh -c 'umask 077; echo root > /opt/made; stat -c %u /opt/made'");
    assert.equal(root.stdout, '0\n', root.stderr);
    const read = await sh('linux cat /opt/made; echo "status=$?"', as);
    assert.equal(read.stdout, 'status=1\n');
    assert.match(read.stderr, /Permission denied/);
    const own = await sh(
      "linux sh -c 'umask 077; echo mine > a; mv a b; cat b ; stat -c %u b; rm b; echo home > ~/c; cat ~/c'; cat ~/c",
      as
    );
    assert.equal(own.stdout, 'mine\n1000\nhome\nhome\n', own.stderr);
    await sh("linux sh -c 'echo open > /opt/later'; chmod 600 /opt/later");
    const later = await sh('sleep 2; linux cat /opt/later; echo "status=$?"', as);
    assert.equal(later.stdout, 'status=1\n');
  });

  for (const [name, id, images] of [
    ['the box without an image', '', []],
    ['Alpine', 'alpine\n', [ALPINE]],
    ['Debian', 'debian\n', [DEBIAN]],
  ])
    test(`a program runs with its caller's ids in ${name}`, async (t) => {
      if (skipWithout(ENGINE, ...images)) return t.skip(skipWithout(ENGINE, ...images));
      const { sh, page } = await boot(t, [ENGINE, ...images]);
      const as = { user: 'cone', cwd: '/tmp' };
      const at = images.length ? '' : '/mnt/slicc';
      const guest = (script) => sh(`linux sh -c '${script}'`, as);
      const made = await guest(
        `cp ${at}/home/t/elf-static ${at}/tmp/tool; chmod 6755 ${at}/tmp/tool; sed -n s/^ID=//p /etc/os-release 2>/dev/null`
      );
      assert.equal(made.stdout, id, made.stderr);
      const seven = await sh('stat -c %a tool; cp /home/t/elf-static /opt/bits', { cwd: '/tmp' });
      assert.equal(seven.stdout, '755\n', seven.stderr);
      await sh('chmod 6755 /tmp/tool /opt/bits');
      await page.evaluate(() => globalThis.sliccRestart());
      const ids = await guest(
        `for f in ${at}/tmp/tool ${at}/opt/bits; do $f sleep 1 >/dev/null & sleep 0.5; grep ^[UG]id: /proc/$!/status; done; grep ^kw9p: /proc/mounts | grep -vc nosuid,nodev`
      );
      const own = 'Uid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\n';
      assert.equal(ids.stdout, `${own}${own}0\n`, ids.stderr);
    });
});

describe('users', () => {
  test("seven's user cone is the guest's user, and gets no sudo from the image", async (t) => {
    const why = skipWithout(ENGINE, ALPINE, DEBIAN);
    if (why) return t.skip(why);
    const { sh, page } = await boot(t, [ENGINE, ALPINE, DEBIAN]);
    const as = { user: 'cone', cwd: '/tmp' };
    const bare = await sh('linux /home/t/elf-static ids', as);
    assert.equal(bare.stdout, 'uid=1000 gid=1000\n', bare.stderr);
    const alpine = await sh(
      'linux /home/t/elf-musl ids; linux sudo -n id -u; echo "status=$?"',
      as
    );
    assert.match(alpine.stdout, /^uid=1000 gid=1000\n/, alpine.stderr);
    assert.match(alpine.stdout, /status=1\n$/);
    assert.doesNotMatch(alpine.stdout, /^0$/m);
    const debian = await sh('linux /home/t/elf-glibc ids', as);
    assert.equal(debian.stdout, 'uid=1000 gid=1000\n', debian.stderr);
    const guestSudo = await page.evaluate(() =>
      globalThis.sliccGuest({ distro: 'debian', script: 'sudo -n id -u; echo "status=$?"' })
    );
    assert.match(guestSudo.stdout, /^status=1\n$/);
    assert.match(guestSudo.stderr, /password is required/);
    const root = await sh('linux sudo -n id -u; linux ./elf-glibc ids');
    assert.equal(root.stdout, '0\nuid=0 gid=0\n', root.stderr);
  });

  const ONE = { uid: 1001, gid: 1001, user: 'scoop-one', groups: [1001, 100] };
  const helpers = (page) =>
    page.evaluate(async () =>
      (await globalThis.sliccPs()).filter((row) => /linux-files/.test(row))
    );

  test('each other user has a box of their own, with their own files', async (t) => {
    if (skipWithout(ENGINE, ALPINE)) return t.skip(skipWithout(ENGINE, ALPINE));
    const { sh, page } = await boot(t, [ENGINE, ALPINE]);
    const one = { user: 'scoop-one', cwd: '/home/scoop-one' };
    const two = { user: 'scoop-two', cwd: '/tmp' };
    await sh('umask 077; echo root > /opt/private');
    await sh('echo two > ~/named', { user: 'scoop-two', cwd: '/home/scoop-two' });
    const own = await sh(
      "echo seven > a; chmod 600 a; linux sh -c 'cat a; echo guest >> a; umask 077; echo b > b; mv b c; ln -s c l; touch -d @1000000000 c; stat -c \"%u %a\" a; id -u'; cat a l; stat -c '%U %a %Y %n' c; cp /home/t/elf-static tool; ./tool ids",
      one
    );
    assert.equal(
      own.stdout,
      'seven\n1000 600\n1000\nseven\nguest\nb\nscoop-one 600 1000000000 c\nuid=1000 gid=1000\n',
      own.stderr
    );
    const other = await sh(
      'export USER=root LOGNAME=root HOME=/root; linux sh -c "cat /home/scoop-one/a; cat /opt/private; echo x > /opt/new; echo two > /tmp/two"; stat -c %U /tmp/two',
      two
    );
    assert.equal(other.stdout, 'scoop-two\n');
    assert.equal(other.stderr.match(/ermission denied/g)?.length, 3, other.stderr);
    const inside = await page.evaluate(
      (stamp) =>
        globalThis.sliccGuest({
          distro: 'alpine',
          stamp,
          user: 'root',
          script:
            'id -u; cat /home/scoop-one/a; cat /opt/private; ls /home/scoop-two; cat /home/scoop-two/named; echo x > /mnt/slicc/etc/x; ls /mnt/slicc | grep -c -e proc -e dev -e sys',
        }),
      ONE
    );
    assert.equal(inside.stdout, '0\nseven\nguest\n0\n', inside.stderr);
    assert.equal(inside.stderr.match(/ermission denied/g)?.length, 3, inside.stderr);
    const [first, second, alone] = await Promise.all([
      sh('linux sleep 4', one),
      sh('sleep 2; linux sh -c "ps | grep -c [s]leep.4"', two),
      sh('linux-files; echo "status=$?"', two),
    ]);
    assert.deepEqual([first.status, second.stdout], [0, '0\n']);
    assert.equal(alone.stdout, 'status=0\n');
    assert.deepEqual((await helpers(page)).map((row) => row.slice(0, 4)).sort(), ['1001', '1002']);
  });

  const PACKAGE = {
    Alpine:
      'apk mkpkg --info name:packed --info version:1-r0 --files p --output packed.apk && sudo apk add -q --no-network --allow-untrusted ./packed.apk',
    Debian:
      'mkdir p/DEBIAN; printf "Package: packed\\nVersion: 1\\nArchitecture: all\\nMaintainer: x <x@example.test>\\nDescription: x\\n" > p/DEBIAN/control; dpkg-deb -b p packed.deb >/dev/null && sudo apt-get install -y ./packed.deb >/dev/null; sudo sh -c "f=\\$(mktemp); chown _apt \\$f; setpriv --reuid=_apt test -r \\$f || echo unreadable; rm \\$f"',
  };
  for (const [name, image] of [
    ['Alpine', ALPINE],
    ['Debian', DEBIAN],
  ])
    test(`a user adds packages to a box of their own, in ${name}`, async (t) => {
      if (skipWithout(ENGINE, image)) return t.skip(skipWithout(ENGINE, image));
      const { sh, page } = await boot(t, [ENGINE, image]);
      const one = { user: 'scoop-one', cwd: '/home/scoop-one' };
      const added = await sh(
        `linux sh -c 'sudo -n id -u; mkdir -p p/usr/bin; printf "#!/bin/sh\\necho packed\\n" > p/usr/bin/packed; chmod 755 p/usr/bin/packed; ${PACKAGE[name]}; packed; sudo sh -c "echo x > /mnt/slicc/etc/x"'; ls /etc/x`,
        one
      );
      assert.equal(added.stdout, '0\npacked\n', added.stderr);
      assert.match(added.stderr, /ermission denied/);
      const gone = await sh(
        `linux sh -c 'cd /tmp; exec 3>f 4<f; rm f; echo still here >&3; cat <&4'`,
        one
      );
      assert.equal(gone.stdout, 'still here\n', gone.stderr);
      await page.evaluate(() => globalThis.sliccRestart());
      assert.equal((await sh('linux packed', one)).stdout, 'packed\n');
      const two = await sh('linux packed; linux sudo -n id -u', {
        user: 'scoop-two',
        cwd: '/tmp',
      });
      assert.equal(two.stdout, '0\n');
      const disks = () => page.evaluate(() => globalThis.sliccDisks());
      const own = `kwdisk:slicc-linux-${name.toLowerCase()}-1001-scoop-one-v1`;
      assert.ok((await disks()).includes(own), (await disks()).join());
      await page.evaluate(() => globalThis.sliccLeave('scoop-one'));
      const after = await sh('linux packed; linux id -u', { user: 'scoop-one', cwd: '/tmp' });
      assert.equal(after.stdout, '1000\n');
      assert.ok(!(await disks()).includes(own), (await disks()).join());
      assert.ok((await disks()).some((disk) => disk.includes('-1002-scoop-two-')));
    });

  test("the guest's user has the groups the user has in seven, and only those", async (t) => {
    if (skipWithout(ENGINE, ALPINE)) return t.skip(skipWithout(ENGINE, ALPINE));
    const { sh, page } = await boot(t, [ENGINE, ALPINE]);
    const groups = async () => {
      const done = await sh('linux id -G', { user: 'scoop-one', cwd: '/tmp' });
      return done.stdout.trim().split(' ');
    };
    const image = await groups();
    assert.ok(!image.includes('4321'), image.join());
    for (const joins of [true, false]) {
      await page.evaluate((on) => globalThis.sliccTeam('scoop-one', on), joins);
      assert.deepEqual((await groups()).sort(), [...image, ...(joins ? ['4321'] : [])].sort());
    }
  });

  test('a program whose box stops says so, and nothing of the box stays', async (t) => {
    if (skipWithout(ENGINE, ALPINE)) return t.skip(skipWithout(ENGINE, ALPINE));
    const { sh, page } = await boot(t, [ENGINE, ALPINE]);
    const as = { user: 'scoop-one', cwd: '/tmp' };
    await sh('linux true', as);
    const running = sh('linux sleep 60; echo "status=$?"', as);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await page.evaluate(() => globalThis.sliccRestart());
    const ended = await running;
    assert.equal(ended.stdout, 'status=137\n');
    assert.equal(ended.stderr, 'sleep: the Linux box was stopped, and the program with it\n');
    assert.deepEqual(await helpers(page), []);
    const again = await sh('linux id -u', as);
    assert.equal(again.stdout, '1000\n', again.stderr);
  });

  test("a user whose box can't start gets no other box", async (t) => {
    if (skipWithout(ENGINE, ALPINE)) return t.skip(skipWithout(ENGINE, ALPINE));
    const { sh } = await boot(t, [ENGINE, ALPINE]);
    await sh(
      'linux true; rm /opt/slicc/runtimes/node_modules/@ai-ecoverse/slicc-linux/dist/files.mjs'
    );
    const done = await sh('linux id -u; echo "status=$?"', { user: 'scoop-one', cwd: '/tmp' });
    assert.equal(done.stdout, 'status=126\n');
    assert.match(done.stderr, /^id: the Linux box couldn't start: /);
    assert.equal((await sh('linux id -u')).stdout, '0\n');
  });

  test('an image older than the kernel is refused by name, with the exact image that fits', async (t) => {
    if (skipWithout(ENGINE, ALPINE)) return t.skip(skipWithout(ENGINE, ALPINE));
    const { sh } = await boot(t, [ENGINE, ALPINE], {}, imageOf('0.0.1-1', 3));
    const done = await sh('linux uname -m; echo "status=$?"');
    const { version, slicc } = packed[ENGINE];
    assert.match(done.stdout, /status=126/);
    assert.equal(
      done.stderr,
      [
        `uname: the root image ${ALPINE} 0.0.1-1 is built for unkernel ABI 3 (${slicc.unkernel.base}), but ${ENGINE} ${version} has ABI ${slicc.unkernel.abi} (${slicc.unkernel.base}).`,
        `  To get the image that fits: Install / Update → Optional packages → Alpine Linux root image → Update, or: pnpm add -g ${ALPINE}@${version}`,
        '',
      ].join('\n')
    );
  });

  test('an image newer than the kernel is refused with the way back to the one that fits', async (t) => {
    if (skipWithout(ENGINE, DEBIAN)) return t.skip(skipWithout(ENGINE, DEBIAN));
    const { sh } = await boot(t, [ENGINE, DEBIAN], {}, imageOf('99.0.0-1', 99));
    const done = await sh('linux ./elf-glibc hello; echo "status=$?"');
    const { version, slicc } = packed[ENGINE];
    assert.match(done.stdout, /status=126/);
    assert.equal(
      done.stderr,
      [
        `./elf-glibc: the root image ${DEBIAN} 99.0.0-1 is built for unkernel ABI 99 (${slicc.unkernel.base}), but ${ENGINE} ${version} has ABI ${slicc.unkernel.abi} (${slicc.unkernel.base}).`,
        `  To go back to the image that fits: Install / Update → Optional packages → Debian Linux root image → Remove, then: pnpm add -g ${DEBIAN}@${version}`,
        `  Or update Linux in Install / Update: a newer ${SELF} may fit the newer image.`,
        '',
      ].join('\n')
    );
  });

  test("the images the advice names exist at the kernel's version, and they and the newest revision fit it", async () => {
    const { version, slicc } = packed[ENGINE];
    for (const name of [ALPINE, DEBIAN]) {
      const dir = await advised(name, version);
      assert.ok(dir, `${name}@${version}`);
      assert.equal(releaseOf(packed[name].version), releaseOf(version), name);
      for (const manifest of [manifests({ [name]: dir })[name], packed[name]]) {
        const { abi, base } = manifest.slicc.rootfs;
        assert.deepEqual({ abi, base }, { abi: slicc.unkernel.abi, base: slicc.unkernel.base });
      }
    }
  });
});

describe('devices', () => {
  test("a guest gets no serial port, USB, camera, Bluetooth or sound card of the browser's", async (t) => {
    if (skipWithout(ENGINE, ALPINE)) return t.skip(skipWithout(ENGINE, ALPINE));
    const { sh } = await boot(t, [ENGINE, ALPINE]);
    const found = await sh(
      "linux sh -c 'ls -d /dev/ttyACM* /dev/ttyUSB* /dev/bus/usb /dev/video* /dev/snd/pcm* /dev/dsp* /dev/fb* /dev/dri /sys/bus/usb/devices/* /sys/bus/platform/devices/kwbt /sys/class/video4linux/* /sys/class/sound/card* 2>/dev/null; echo end'"
    );
    assert.equal(found.stdout, 'end\n', found.stderr);
  });
});

describe('updates', () => {
  test("a page left open during an update loads all of the new kernel's SDK", async (t) => {
    if (skipWithout(ENGINE)) return t.skip(skipWithout(ENGINE));
    const live = { ...dirs, [ENGINE]: await sdkCopy(dirs[ENGINE], '1.0.0') };
    const own = await packageServer(live);
    t.after(() => own.close());
    const rows = (version) => [rowOf(SELF), rowOf(ENGINE, { ...packed[ENGINE], version })];
    const { page, sh } = await boot(t, [ENGINE], {}, () => rows('1.0.0'), own.url);
    const loaded = () => page.evaluate(() => (globalThis.sliccSdk ?? []).splice(0).sort());
    const before = await sh('linux ./elf-static hello');
    assert.equal(before.stdout, 'hello from aarch64 linux, 1 args\n', before.stderr);
    const first = await loaded();
    assert.ok(first.includes('1.0.0 web.mjs'), first.join());
    live[ENGINE] = await sdkCopy(dirs[ENGINE], '2.0.0');
    await page.evaluate((config) => globalThis.sliccUpdate(config), {
      base: own.url,
      installed: [SELF, ENGINE],
      runtimes: rows('2.0.0'),
      page: `${own.url}${SELF}/dist/page.js?v=2.0.0`,
    });
    const after = await sh('linux ./elf-static hello');
    assert.equal(after.stdout, 'hello from aarch64 linux, 1 args\n', after.stderr);
    assert.deepEqual(
      await loaded(),
      first.map((line) => line.replace('1.0.0', '2.0.0'))
    );
  });

  async function open(t, live, names, version) {
    const own = await packageServer(live);
    t.after(() => own.close());
    const rows = () => names.map((name) => rowOf(name, manifests(live)[name]));
    const opened = await boot(t, names.slice(1), {}, rows, own.url, `?v=${version}`);
    const update = (next, stamp) => {
      Object.assign(live, next);
      return opened.page.evaluate((config) => globalThis.sliccUpdate(config), {
        base: own.url,
        installed: names,
        runtimes: rows(),
        page: `${own.url}${SELF}/dist/page.js?v=${stamp}`,
      });
    };
    return { ...opened, update };
  }

  test('a page left open updates from the last release to this one and keeps the guest', async (t) => {
    if (skipWithout(ENGINE, ALPINE)) return t.skip(skipWithout(ENGINE, ALPINE));
    const last = await lastRelease();
    const names = [SELF, ENGINE, ALPINE];
    const released = manifests(last);
    const pin = released[SELF].dependencies[ENGINE];
    assert.deepEqual([released[ENGINE].version, released[ALPINE].version], [pin, pin]);
    const { sh, update } = await open(t, { ...last }, names, 'last');
    const before = await sh('linux ./elf-musl hello; linux sh -c "echo kept > /etc/kept; sync"');
    assert.equal(before.stdout, 'hello from aarch64 linux, 1 args\n', before.stderr);
    const old = await sh('linux uname -r');
    await update(Object.fromEntries(names.map((name) => [name, dirs[name]])), 'next');
    const after = await sh('linux ./elf-static hello; linux ./elf-musl hello; linux cat /etc/kept');
    assert.equal(
      after.stdout,
      `${'hello from aarch64 linux, 1 args\n'.repeat(2)}kept\n`,
      after.stderr
    );
    const other = await sh('linux id -u', { user: 'scoop-one', cwd: '/tmp' });
    assert.equal(other.stdout, '1000\n', other.stderr);
    const now = await sh('linux uname -r');
    t.diagnostic(`${old.stdout.trim()} → ${now.stdout.trim()}`);
  });
});
