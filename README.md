# slicc-linux

![Sliccy, a felt ice-cream cone, peers into a computer case where three elves work at tiny benches](https://raw.githubusercontent.com/ai-ecoverse/slicc-linux/main/docs/hero.webp)

`@ai-ecoverse/slicc-linux` runs Linux programs from SLICC's shell. An aarch64 ELF file, or an x86-64 one through box64, runs in [unkernel](https://github.com/pithings/unkernel)'s Linux box (Linux on WebAssembly) and behaves like a native child of seven's bash: `./tool args`, pipes, `$?`, Ctrl-C and the window size work as on Linux.

It is an optional runtime: seven doesn't ship it. Install it from Install / Update → Optional packages → Linux, or with `pnpm add -g @ai-ecoverse/slicc-linux`, together with the pieces it uses:

| Package | What it is | Needed for |
|---|---|---|
| `@ai-ecoverse/wasm-unkernel` | unkernel's kernel and SDK (GPL-2.0 kernel, MIT SDK), a dependency of this package | everything |
| `@ai-ecoverse/slicc-alpine` | Alpine root image (4 MB) | dynamic musl programs |
| `@ai-ecoverse/slicc-debian` | Debian root image (78 MB) | dynamic glibc programs, x86-64 |
| `@ai-ecoverse/slicc-box64` | box64 and the x86-64 libraries, as a layer (8 MB) | x86-64 programs |
| `@ai-ecoverse/unkernel-pam-slicc` | `pam_slicc.so` | guest sudo through seven's approvals (optional) |

Static aarch64 programs need nothing more. The root images, box64 and the PAM module are separate optional packages, so the 78 MB Debian image is downloaded only by those who install it.

## What's in the package

- `slicc.commands`: `linux` and `linux-binfmt`, one JS command (`dist/linux.mjs`), and `linux-files` (`dist/files.mjs`), which only the page starts.
- `slicc.binfmt`: the rules `elf-aarch64` and `elf-x86-64` (ELF64, little-endian, `e_type` `EXEC` or `DYN`, `e_machine` 183 or 62), both naming `linux-binfmt` with `preserveArgv0`. slicc-kernel scans command roots in order and the first that names an id wins, so these rules beat seven's `/os/runtimes` stubs once the package is installed.
- `slicc.runtime`: id `linux`, label `Linux`, page module `dist/page.js`, facade `linux` on port 7401.

`dist/` is built from `src/` by slicc-runtime's bundler (`npm run build`, also at `prepack` and `pretest`), since JS commands and page modules must be single files without bare imports. unkernel itself is not bundled: the page imports `dist/web.mjs` of the installed `wasm-unkernel` when it first boots a box.

That import carries the kernel's version (`dist/web.mjs?v=<version>`), as bios does for page modules, so a page that stays open during an update gets the new SDK for the new kernel. The SDK is several files that import each other by plain paths, and a browser keeps every module it has loaded under its URL. So `src/sdk.js` reads those imports first and adds an import map that gives each of the SDK's modules the same `?v=`.

## Commands

- `linux <program> [args…]`: runs a file of seven's by path (`linux ./tool`), or a guest program by name (`linux uname -a`, `linux apk add jq`).
- `linux-binfmt <file> <argv0> [args…]`: what the binfmt rules run, so `./tool` straight from bash works.

The launcher is slicc-runtime's: it sniffs the file (4 KiB and `PT_INTERP`), connects to the `linux` facade (`SLICC_LINUX_URL`) and speaks the framed, credit-limited stdio protocol. A file that isn't ELF is refused with exit 126: `linux: ./x: not an ELF file` for `linux-binfmt`, `linux: ./x: not a Linux program (…)` for `linux`.

## Choosing the box

The page keeps one unkernel VM per root image, booted on first use and kept warm: `none` (no image), `alpine` and `debian`. It picks one per program:

| Program | Box |
|---|---|
| static aarch64 | a box that is already running (Alpine or Debian first), else the `static` setting, `none` by default (the fastest cold start) |
| dynamic, `PT_INTERP` `/lib/ld-musl-aarch64.so.1` | Alpine |
| dynamic, `PT_INTERP` `/lib/ld-linux-aarch64.so.1` | Debian |
| x86-64 | Debian with the box64 layer, run as `box64 <file>` with `BOX64_ARG0` set to `argv[0]` |
| a guest program by name, or a script | a running Alpine or Debian box, else the `distro` setting if installed, else any installed image, else `none` |

Before it boots an image, for a file or for a command by name, it checks that the image's `slicc.rootfs` `abi` and `base` equal `wasm-unkernel`'s `slicc.unkernel`.

## Missing pieces

When a piece is missing, the program exits 126 and the launcher prints slicc-runtime's `explain()` text, for example:

```
./tool: a Linux program (ELF 64-bit aarch64, dynamic, musl). Seven can run it with Alpine Linux root image:
  Install / Update → Optional packages → Alpine Linux root image, or: pnpm add -g @ai-ecoverse/slicc-alpine
```

- no `wasm-unkernel`: names it;
- a dynamic musl or glibc program without its image: names `slicc-alpine` or `slicc-debian`;
- x86-64 without `slicc-debian` or `slicc-box64`: names those missing;
- a dynamic linker in neither image, or a machine other than aarch64 and x86-64: says seven can't run it;
- an image whose `abi` or `base` differs from `wasm-unkernel`'s: the first line of `explainMismatch()`, naming both packages, versions, ABIs and bases, then how to get the image that fits.

`wasm-unkernel` comes only with slicc-linux, so the advice for a mismatch is about the image. The images are published with the kernel's version number, so the message names that exact version, never `latest`. For an image that is newer than the kernel:

```
./tool: the root image @ai-ecoverse/slicc-debian <newer> is built for unkernel ABI <n> (<base>), but @ai-ecoverse/wasm-unkernel <version> has ABI <m> (<base>).
  To go back to the image that fits: Install / Update → Optional packages → Debian Linux root image → Remove, then: pnpm add -g @ai-ecoverse/slicc-debian@<version>
  Or update Linux in Install / Update: a newer @ai-ecoverse/slicc-linux may fit the newer image.
```

Remove comes first because seven moves an image added with `pnpm add -g` into `/opt/slicc/runtimes` only when none is there or the one there is older. For an image that is older than the kernel, the message offers **Update** or the same `pnpm add -g` command.

What's installed comes from `host.runtimes()` (`rootfs`, `layer` and `unkernel` fields), and from `host.files(pkg, 'package.json')` for the known packages, whichever answers.

## The box

- **Boot:** `createKernel({ distro, worker: true, cpus, disks, mounts, net })` of the installed unkernel. A worker box takes `min(4, hardwareConcurrency)` CPUs when the page is cross-origin isolated, one otherwise.
- **Devices:** none of the browser's. unkernel attaches serial ports, USB, Bluetooth, a camera, a microphone, sound or a display only when `createKernel` is asked for them, and slicc-linux asks for none.
- **Files:** seven's OPFS root is mounted at `/mnt/slicc` over 9p (`src/fs.js`). Modes, owners and symlinks come from seven's kernel (`lstat`, `readlink` through a kernel client, cached for a second); a file it says nothing about is root's alone, and a file or folder that the guest makes where its `user` may write is `user`'s. A guest `chmod` goes to seven's kernel. Files have plain permissions (`rwx`) on both sides, and seven's tree and its bind mounts are mounted `nosuid,nodev`; every guest write posts `postFsNotice`. A file that is deleted while a guest program has it open stays usable for that program, in the page's memory, up to 512 MB for all such files. A `chown` in the guest isn't passed on to seven: the guest shows the new owner while the box runs, and giving a file to `user` changes nothing. `/os`, `/.slicc` and `/.slicc-unlinked` are hidden.
- **Paths:** with an image, every top-level directory of the root that the image doesn't own (`/home`, `/tmp`, `/opt`, `/workspace`, …) is bind-mounted at the same path, so the program, its cwd and paths in its arguments are the same in both worlds. Other paths are at `/mnt/slicc/<path>`. `HOME`, `PWD` and `TMPDIR` are mapped the same way.
- **Environment:** the caller's, without `PATH`, `SHELL`, `PNPM_HOME`, `LD_*`, `OLDPWD`, seven's proxy and CA variables and the `SLICC_*_URL` facades, plus `SLICC_LINUX=1` and the guest's own network variables.
- **Users:** seven's root and the user `cone` (uid 1000) share one box per image: root is the guest's root, `cone` is the guest's `user` (uid 1000 too). Every other user of seven's has boxes of their own, as the guest's `user`; see [A box per user](#a-box-per-user). The user is the one seven's kernel names for the connection, never what the program says. The box without an image gets that account at boot. unkernel's images give `user` sudo without a password, so the shared image boxes take that away at boot (`/etc/sudoers.d/kw-user`, `/etc/doas.d/kw-user.conf`), as root and before any program runs, and refuse to boot if they can't. Only seven's root then gets guest root there without asking, through Debian's sudo or a doas rule for root on Alpine; `cone` needs the sudo approvals below.
- **argv[0]:** kept with `exec -a` through the first of `/bin/sh` and `/bin/bash` that has it.
- **Terminal:** when stdin and stdout are both terminals, the program runs on a guest pty sized from the terminal; seven's terminal goes raw, so Ctrl-C reaches the guest's line discipline and `SIGWINCH` resizes. Otherwise it runs on pipes, and `SIGINT`, `SIGTERM`, `SIGHUP`, `SIGQUIT`, `SIGUSR1` and `SIGUSR2` are forwarded. A guest program killed by signal *n* makes the launcher die of the same signal.
- **Layers:** every installed package with a `slicc.layer` for the box's image (and whose `requires` are installed) is attached as a read-only disk, mounted at `/run/slicc/layers/<id>`, and its `binds` are bind-mounted into place. A box that booted before a layer was installed is restarted when it's idle. With box64, an x86-64 binfmt rule is registered in the guest too, so x86-64 children of guest programs run.
- **Persistence:** with the `data` setting (on by default) the shared image box attaches unkernel's persistent data disk (IndexedDB `kwdata`, one store per image, `slicc-linux-<distro>`), so root changes such as `apk add` survive a reload. The tab that holds the Web Lock `slicc-linux:<store>` gets it; another tab gets a snapshot that isn't kept.

## A box per user

A user other than root and `cone` gets a box of their own for each image, with its own kernel, processes, network ports and `/`. Boxes share only the read-only images and layers.

- **Files:** every file call of the box goes to `linux-files`, a small program that seven's kernel runs as that user, one per box. So seven decides each access as it does for the user's other programs, for the guest's root too. The guest shows the user's files as `user`'s (uid 1000). `/proc`, `/sys` and `/dev` of seven's aren't shown.
- **Groups:** the guest's `user` gets the groups that the user has in seven. After a change the box starts anew once no program runs in it.
- **Root in the box:** `sudo` and `doas` work without a question there, so users can add packages. It's root of that box only; for seven's files it's still the user. Under Debian's `sudo`, temporary files go to the box's own `/var/tmp` (`TMPDIR`), since `apt` needs a place where root can give files away.
- **Start and end:** the box starts with the user's first program and stops ten minutes after the last one. At most four boxes wait like that; when another starts, the one idle longest stops. What a program left running in the background ends then too. A program whose box is stopped, by an update for example, ends with `./tool: the Linux box was stopped, and the program with it` and 137.
- **When it can't start,** the program exits 126 and says why. It never runs in another user's box.
- **The disk:** changes to the box's `/` are kept on the user's own data disk, `slicc-linux-<distro>-<uid>-<name>`. The disk of a user whom seven no longer has is deleted when the page loads and before a user's box starts. Packages in the box of root and `cone` aren't in it.

## Network

The guest reaches the web through seven's kernel proxy: `host.network.dial(host, port)`, a CONNECT tunnel into the kernel's `127.0.0.1:3128`, which terminates TLS with seven's CA and hands requests to seven's transport.

- **Worker box (the default):** unkernel takes no page-side network in a worker, so the page listens on vsock 3128 and the guest forwards its loopback `127.0.0.1:3128` there (`nc -lk … -e kwbox vsock connect 3128`, busybox's `nc` where the image has none). Programs get `http_proxy`, `https_proxy` and the rest. The page answers each proxy connection: `CONNECT host:port` becomes `dial(host, port)`; an absolute-form `http://` request becomes `dial(host, port)` with the request in origin form and `Connection: close`; an absolute-form `https://` request on the default port (busybox wget sends those) goes to `dial(host, 80)`, which seven's guest transport upgrades to https. `sudo` keeps the proxy (`env_keep`, doas `setenv`), and so does apt.
- **Inline box** (`"worker": false`): transparent. Names resolve to synthetic `198.18.0.0/15` addresses and each connection becomes a dial; programs need no proxy settings.
- **CA:** at boot, as root, seven's CA bundle (`/etc/ssl/certs/slicc-kernel-ca.pem`, read through a kernel client, else OPFS) goes into `/usr/local/share/ca-certificates/slicc-seven-N.crt` and the image's bundle, and `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `PIP_CERT` and `GIT_SSL_CAINFO` point at it.
- Ports that wait for the server's first byte (21, 22, 23, 25, 110, 143, 587, 3306) are refused at once.
- `"net": false` keeps the box offline.

## Sudo approvals (optional)

With `"pam": true`, `@ai-ecoverse/unkernel-pam-slicc` installed and a host that offers `approve`, the image boxes that root and `cone` share install `pam_slicc.so` at boot (Debian: sudo's own PAM; Alpine: `sudo-rs`, added with `apk` through the network), and guest `sudo` asks seven's approvals. The module talks to the page on vsock 7117 from a reserved port, and the page checks the claim against the guest's procfs before it asks. Every guest `sudo` asks: the bridge keeps no timestamps of its own (the guest's sudoers sets `timestamp_timeout=0` too), since a bare `sudo -k` or `sudo -K` never reaches PAM and so couldn't clear one. A host that passes its own `stamps` gets seven's 5-minute stamps per tty session, and `sudo -k <cmd>` clears the caller's stamp and `sudo -K <cmd>` all of the user's. Without the package or the host's `approve`, the setting logs why and the image's sudo is left as it is.

## Settings

`localStorage['slicc-linux']`, JSON, each field optional:

| Field | Default | |
|---|---|---|
| `distro` | `alpine` | the box for guest programs by name |
| `static` | `none` | the box for static programs when none is running |
| `worker` | `true` | run the kernel in a worker |
| `cpus` | see above | CPUs of a worker box (1–16) |
| `net` | `true` | the guest's network |
| `data` | `true` | the persistent data disk |
| `pam` | `false` | sudo approvals |

## For slicc-windows: `guest()`

`dist/page.js` also exports `guest(options)`. Imported from `host.files('@ai-ecoverse/slicc-linux', 'dist/page.js')`, with or without bios's `?v=` query, it shares the boxes of the instance seven activated: the activation is kept on `globalThis` under `Symbol.for('@ai-ecoverse/slicc-linux/page')`. It waits for `activate()` up to `waitMs` (30 s), then rejects with `code` 126.

```js
const linux = await guest({ distro: 'debian', box64: true, layers: ['wine64'], stamp });
linux.spawn(file, args, { user, cwd, env, pty: false }); // an unkernel child; `background: true` lets the box rest
linux.exec(file, args, { user, cwd, env });              // { exitCode, stdout, stderr }
linux.path(sevenPath);                                    // the guest path
linux.user(stamp);                                        // 'root' or 'user', else throws with code 126
linux.env(env);                                           // the caller's environment, mapped
linux.layers;                                             // { box64: '/run/slicc/layers/box64', … }
linux.data;                                               // '/data', or null when not persistent
linux.info;                                               // { state, distro, net, bootMs, … }
linux.restart();                                          // stop the box; the next call boots it again
```

`stamp` is the kernel's stamp of the program that asks (`request.stamp`) and picks that user's box. Call `guest()` for each program, since a user's box may have rested in between. Without it, `guest()` gives the box that root and `cone` share, and `linux.user()` refuses anyone else.

It rejects with `code` 126 and the `explain()` text when the image, box64 or the kernel is missing, and with `layers` naming a layer that isn't installed.

## Tests

`npm test` runs `test/integration/linux.test.mjs` in Chrome (slicc-shared-web's harness). The page `test/integration/page/` is a small host: it boots slicc-kernel on OPFS with the `linux` facade, installs bash, coreutils, the TLS engine and the packed `slicc-linux`, serves the other packages with Range support from `test/integration/serve.mjs`, and activates `dist/page.js`. The packages come from `SLICC_LINUX_PACKAGES` (directories of `npm pack` tarballs, separated like `PATH`) and otherwise from the registry: `wasm-unkernel` at the version `package.json` pins, the two root images at that same version, and the others at `latest` (never a reserved `0.0.0` placeholder), and a package counts only when it has its payload; tests whose packages are missing are skipped, except in CI (`CI` set), where a missing package fails the run. slicc-kernel is the devDependency (1.195.0 or later has the binfmt rules the direct-exec tests use); `SLICC_KERNEL_TARBALL` replaces it with a packed build.

- missing pieces: no kernel, no Alpine image, no Debian or box64, a file that isn't ELF;
- a static aarch64 program without an image: stdout, stderr and exit codes, a pipe of 20,000 lines through two of them, 20 MB through one, `argv`, signals both ways, Ctrl-C on a terminal (130) and the terminal's size;
- a musl program in Alpine, a glibc one in Debian, an x86-64 one through box64;
- binfmt: `./tool` straight from bash, through a symlink, in a pipe, the missing-image message, x86-64;
- the network: curl over http and https in a worker box with seven's CA as the issuer, a refused ssh port, the transparent inline box;
- `guest()`: the Debian box with box64, a missing layer;
- users: `cone` runs as the guest's `user` in all three boxes and gets no sudo from the images, while seven's root does; each other user has a box of their own, with their own files, packages and disk; a program whose box stops, and a box that can't start; an image older or newer than the kernel is refused with the exact image that fits, and both images exist at the kernel's version (this one fails instead of skipping when they aren't on npm yet, so a kernel update can't be merged before its images);
- devices: a guest sees no serial port, USB, camera, Bluetooth, sound card or display;
- files: a renamed file keeps its mode in seven; the guest shows a file's owner in seven; a program from seven's tree runs with its caller's ids in all three boxes, also after a restart;
- updates: a page left open while `wasm-unkernel` changes loads every module of the new SDK, and one left open since the last release on npm changes to this one with the guest's files kept;
- sudo approvals: a denied and an approved `sudo id -u` in the Debian guest, through the host's `approve`.

`test/integration/bios.test.mjs` runs the packed runtime inside seven itself. CI has no slicc-bios checkout, so its three tests are skipped there, each with the reason in the log. It needs a slicc-bios checkout that hosts runtimes (`SLICC_BIOS_DIR`) and, until bios locks slicc-kernel 1.195.0 or later, that kernel packed (`SLICC_KERNEL_TARBALL`, for example `npm pack @ai-ecoverse/slicc-kernel@1.195.0`), and runs from that checkout, whose harness serves relative paths:

```sh
cd "$SLICC_BIOS_DIR" && SLICC_BIOS_DIR=$PWD SLICC_KERNEL_TARBALL=… SLICC_LINUX_PACKAGES=… \
  node --test --test-global-setup=test/integration/global.mjs <slicc-linux>/test/integration/bios.test.mjs
```

It installs the tarballs into `/opt/slicc/runtimes/node_modules` through bios's installer client, refreshes `sliccRuntimes`, and checks that the runtime's binfmt rules win over bios's stubs, that `./elf-static` runs from bash and pipes, that `./elf-glibc` names `slicc-debian` when it is missing, that glibc and x86-64 programs run once Debian and box64 are installed, and that a scoop has a box of its own that keeps an added package over a reload.

The fixtures in `test/integration/fixtures/elf/` are built from `elf-tool.c` with zig 0.16: `zig cc -target aarch64-linux-musl -static -Os -s` (`elf-static`), `-target aarch64-linux-musl -dynamic` (`elf-musl`), `-target aarch64-linux-gnu.2.17` (`elf-glibc`) and `-target x86_64-linux-gnu.2.17` (`elf-x86-64`).

Measured in Chrome for Testing 158 on an M-series Mac: a static program's first run, the box's boot included, about 0.45 s; a warm run from bash about 60 ms.
