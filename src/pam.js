export const PAM_PORT = 7117;
export const PAM_FRAME_MAX = 65536;
export const PAM_TIMEOUT_MS = 300_000;
export const PAM_READ_MS = 10_000;
export const STAMP_MINUTES = 0;
export const RESERVED_PORTS = 1024;
export const DENIED = 'sudo: approval denied';
export const EXPIRED = 'sudo: the request expired';
export const WITHDRAWN = 'sudo: the request was withdrawn';
export const WAITING = 'slicc: waiting for approval in the browser…';

export const PROGRAMS = {
  sudo: ['/usr/bin/sudo', '/usr/bin/sudo-rs'],
  'sudo-i': ['/usr/bin/sudo', '/usr/bin/sudo-rs'],
  su: ['/usr/bin/su', '/bin/su', '/usr/bin/su-rs'],
  'su-l': ['/usr/bin/su', '/bin/su', '/usr/bin/su-rs'],
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function frame(value) {
  const body = encoder.encode(JSON.stringify(value));
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length);
  out.set(body, 4);
  return out;
}

export function frames(max = PAM_FRAME_MAX) {
  let pending = new Uint8Array(0);
  return {
    push(bytes) {
      const next = new Uint8Array(pending.length + bytes.length);
      next.set(pending);
      next.set(bytes, pending.length);
      pending = next;
    },
    next() {
      if (pending.length < 4) return undefined;
      const length = new DataView(pending.buffer, pending.byteOffset).getUint32(0);
      if (length > max) throw new Error(`a frame of ${length} bytes (at most ${max})`);
      if (pending.length < 4 + length) return undefined;
      const body = pending.subarray(4, 4 + length);
      pending = pending.slice(4 + length);
      return JSON.parse(decoder.decode(body));
    },
  };
}

const SUDO_VALUE = new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-R', '-T', '-U', '-r', '-t']);
const SUDO_LONG = {
  '--user': 'user',
  '--group': 'group',
  '--close-from': '',
  '--chdir': '',
  '--host': '',
  '--prompt': '',
  '--chroot': '',
  '--command-timeout': '',
  '--other-user': '',
  '--role': '',
  '--type': '',
};
const SUDO_FLAGS = {
  v: 'validate',
  k: 'reset',
  K: 'removeAll',
  l: 'list',
  s: 'shell',
  i: 'login',
  n: 'nonInteractive',
  e: 'edit',
};
const SUDO_LONG_FLAGS = {
  '--validate': 'validate',
  '--reset-timestamp': 'reset',
  '--remove-timestamp': 'removeAll',
  '--list': 'list',
  '--shell': 'shell',
  '--login': 'login',
  '--non-interactive': 'nonInteractive',
  '--edit': 'edit',
};

function shortOptions(arg, next, parsed) {
  for (let j = 1; j < arg.length; j += 1) {
    const flag = `-${arg[j]}`;
    if (SUDO_VALUE.has(flag)) {
      const value = arg.slice(j + 1) || next;
      if (flag === '-u') parsed.target = value;
      if (flag === '-g') parsed.group = value;
      return arg.slice(j + 1) ? 0 : 1;
    }
    const name = SUDO_FLAGS[arg[j]];
    if (name) parsed.flags[name] = true;
  }
  return 0;
}

function longOption(argv, i, parsed) {
  const [option, value] = argv[i].split(/=(.*)/s);
  if (option in SUDO_LONG_FLAGS) parsed.flags[SUDO_LONG_FLAGS[option]] = true;
  if (!(option in SUDO_LONG)) return 0;
  const given = value ?? argv[i + 1];
  if (SUDO_LONG[option] === 'user') parsed.target = given;
  if (SUDO_LONG[option] === 'group') parsed.group = given;
  return value === undefined ? 1 : 0;
}

export function sudoCommand(argv) {
  const parsed = { target: 'root', flags: {}, command: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--' || !arg.startsWith('-') || arg === '-') {
      parsed.command = argv.slice(arg === '--' ? i + 1 : i);
      break;
    }
    i += arg.startsWith('--')
      ? longOption(argv, i, parsed)
      : shortOptions(arg, argv[i + 1], parsed);
  }
  return parsed;
}

const named = (value) => typeof value === 'string' && value.length > 0 && value.length <= 256;
const count = (value) => Number.isInteger(value) && value >= -1;
const text = (value, max = 4096) =>
  typeof value === 'string' && value.length <= max && !value.includes('\0');

export function claimOf(value) {
  if (!value || typeof value !== 'object' || value.v !== 1 || value.op !== 'auth') return null;
  const { service, user, ruser, tty, uid, euid, gid, pid, ppid, sid, cwd, argv, env } = value;
  const optional = (field) => field === null || field === undefined || text(field, 256);
  const valid =
    named(service) &&
    optional(user) &&
    optional(ruser) &&
    optional(tty) &&
    [uid, euid, gid, pid, ppid, sid].every((n) => Number.isInteger(n) && n >= 0) &&
    ['started', 'ppidStarted', 'sidStarted'].every((key) => count(value[key])) &&
    (cwd === null || text(cwd)) &&
    Array.isArray(argv) &&
    argv.length > 0 &&
    argv.length <= 4096 &&
    argv.every((arg) => text(arg, 65536)) &&
    (env === undefined ||
      (typeof env === 'object' &&
        env !== null &&
        Object.values(env).every((entry) => text(entry, 1024))));
  if (!valid) return null;
  return {
    service,
    user: user ?? null,
    ruser: ruser ?? null,
    tty: tty ?? null,
    uid,
    euid,
    gid,
    pid,
    ppid,
    sid,
    started: value.started,
    ppidStarted: value.ppidStarted,
    sidStarted: value.sidStarted,
    stdin: value.stdin === 'tty' ? 'tty' : 'none',
    cwd: cwd ?? '/',
    argv: [...argv],
    env: { ...(env ?? {}) },
  };
}

function shellOf(claim) {
  return claim.env.SHELL ?? '/bin/sh';
}

export function asked(claim) {
  const sudo = claim.service === 'sudo' || claim.service === 'sudo-i';
  if (!sudo) {
    const target = claim.user ?? 'root';
    return {
      user: claim.ruser ?? `uid ${claim.uid}`,
      target,
      argv: [...claim.argv],
      path: undefined,
      flags: {},
    };
  }
  const parsed = sudoCommand(claim.argv.slice(1));
  const validate = parsed.flags.validate === true && parsed.command.length === 0;
  const shell = parsed.flags.shell || parsed.flags.login ? [shellOf(claim)] : [];
  const argv = parsed.command.length ? parsed.command : shell;
  return {
    user: claim.ruser ?? claim.user ?? `uid ${claim.uid}`,
    target: parsed.target,
    argv: validate ? [claim.argv[0]] : argv.length ? argv : [...claim.argv],
    path: validate || !argv.length ? undefined : argv[0],
    flags: parsed.flags,
    validate,
  };
}

let serial = 0;

export function sudoRequest(claim, { now = Date.now(), timeoutMs = PAM_TIMEOUT_MS, check } = {}) {
  const what = asked(claim);
  serial += 1;
  const where = check?.ok ? 'the Linux guest' : 'the Linux guest (unchecked)';
  return {
    id: `unkernel-${claim.service}-${serial}-${globalThis.crypto.randomUUID()}`,
    kind: 'sudo',
    user: what.user,
    uid: claim.uid,
    target: what.target,
    argv: what.argv,
    ...(what.path === undefined ? {} : { path: what.path }),
    cwd: claim.cwd,
    pid: claim.pid,
    tag: JSON.stringify({ kind: 'user', where }),
    ...(claim.tty ? { tty: claim.tty } : {}),
    createdAt: now,
    expiresAt: now + timeoutMs,
    always: false,
    stdin: claim.stdin,
    ...(what.validate ? { validate: true } : {}),
    timestamp: true,
    guest: {
      service: claim.service,
      pid: claim.pid,
      ppid: claim.ppid,
      sid: claim.sid,
      tty: claim.tty,
      argv: claim.argv,
      checked: check?.ok === true,
      ...(check?.reason ? { reason: check.reason } : {}),
    },
  };
}

export function stampKey(claim) {
  if (claim.tty && claim.sidStarted >= 0)
    return JSON.stringify(['tty', claim.uid, claim.tty, claim.sid, claim.sidStarted]);
  if (claim.ppidStarted >= 0)
    return JSON.stringify(['ppid', claim.uid, claim.ppid, claim.ppidStarted]);
  return undefined;
}

export function createStamps({ minutes = STAMP_MINUTES, now = () => Date.now() } = {}) {
  const stamps = new Map();
  const limit = () => (typeof minutes === 'function' ? minutes() : minutes);
  return {
    current(claim) {
      const key = stampKey(claim);
      const at = key === undefined ? undefined : stamps.get(key);
      if (at === undefined || limit() === 0) return false;
      if (limit() > 0 && now() - at >= limit() * 60_000) {
        stamps.delete(key);
        return false;
      }
      return true;
    },
    stamp(claim) {
      const key = stampKey(claim);
      if (key === undefined || limit() === 0) return false;
      stamps.set(key, now());
      return true;
    },
    forget(claim) {
      const key = stampKey(claim);
      if (key !== undefined) stamps.delete(key);
    },
    clear(uid) {
      for (const key of [...stamps.keys()])
        if (uid === undefined || JSON.parse(key)[1] === uid) stamps.delete(key);
    },
    get size() {
      return stamps.size;
    },
  };
}

export function personDecided(reply) {
  return (
    reply !== null &&
    typeof reply === 'object' &&
    (reply.answer === 'once' || reply.answer === 'always') &&
    reply.timestamp === true
  );
}

export function allowed(reply) {
  return reply === 'once' || reply === 'always' || personDecided(reply);
}

export function denialOf(reply) {
  const message = reply && typeof reply === 'object' ? reply.message : undefined;
  return typeof message === 'string' && message.startsWith('sudo: ')
    ? message.slice(0, 500)
    : DENIED;
}

export const PROCFS = [
  'p=$1',
  'printf "exe=%s\\n" "$(readlink "/proc/$p/exe")"',
  'printf "uid=%s\\n" "$(sed -n "s/^Uid:[[:space:]]*//p" "/proc/$p/status")"',
  'printf "start=%s\\n" "$(sed "s/.*) //" "/proc/$p/stat" | cut -d" " -f20)"',
  'tr "\\000" "\\n" < "/proc/$p/cmdline"',
].join('\n');

export function procfsScript(pid) {
  return ['sh', ['-c', PROCFS, 'sh', String(pid)]];
}

export function procfsCheck(claim, stdout, programs = PROGRAMS) {
  const lines = stdout.split('\n');
  const field = (key) =>
    (lines.find((line) => line.startsWith(`${key}=`)) ?? '').slice(key.length + 1);
  const argv = lines.slice(3);
  if (argv.at(-1) === '') argv.pop();
  const exe = field('exe');
  const [real, effective] = field('uid').split(/\s+/).map(Number);
  const started = Number(field('start'));
  const wanted = programs[claim.service];
  if (!wanted)
    return {
      ok: false,
      reason: `no program is known for the PAM service ${claim.service}`,
    };
  if (!wanted.includes(exe))
    return { ok: false, reason: `pid ${claim.pid} runs ${exe || 'nothing'}` };
  if (real !== claim.uid) return { ok: false, reason: `pid ${claim.pid} has uid ${real}` };
  if (effective !== 0) return { ok: false, reason: `pid ${claim.pid} isn't running as root` };
  if (claim.started >= 0 && started !== claim.started)
    return { ok: false, reason: `pid ${claim.pid} started at another time` };
  if (argv.join('\0') !== claim.argv.join('\0'))
    return { ok: false, reason: `pid ${claim.pid} has another command line` };
  return { ok: true };
}

export function procfsVerifier(vm, programs = PROGRAMS) {
  return async (claim) => {
    const [file, args] = procfsScript(claim.pid);
    const result = await vm.exec(file, args, { user: 'root' });
    if (result.exitCode !== 0 && !result.stdout)
      return { ok: false, reason: `pid ${claim.pid} is gone` };
    return procfsCheck(claim, result.stdout, programs);
  };
}

async function readFrame(reader, parser) {
  for (;;) {
    const value = parser.next();
    if (value !== undefined) return value;
    const { done, value: bytes } = await reader.read();
    if (done) return undefined;
    parser.push(bytes);
  }
}

function within(promise, ms, timers) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = timers.setTimeout(() => resolve(undefined), ms);
    }),
  ]).finally(() => timers.clearTimeout(timer));
}

function connection(conn, counts, log) {
  const reader = conn.readable.getReader();
  const writer = conn.writable.getWriter();
  const send = (value) => writer.write(frame(value)).catch(() => {});
  return {
    reader,
    send,
    async reply(allow, text) {
      counts[allow ? 'allowed' : 'denied'] += 1;
      await send({
        op: 'reply',
        answer: allow ? 'allow' : 'deny',
        ...(text ? { text } : {}),
      });
      conn.close();
    },
    async refuse(reason) {
      counts.refused += 1;
      log(`pam: refused: ${reason}`);
      await send({
        op: 'reply',
        answer: 'deny',
        text: `slicc: refused: ${reason}`,
      });
      conn.close();
    },
  };
}

async function admit(conn, io, { verify, readMs, timers }) {
  if (conn.remotePort >= RESERVED_PORTS)
    return {
      refused: `port ${conn.remotePort} isn't reserved, so the sender isn't root`,
    };
  let raw;
  try {
    raw = await within(readFrame(io.reader, frames()), readMs, timers);
  } catch (error) {
    return { refused: error.message };
  }
  const claim = claimOf(raw);
  if (!claim) return { refused: "that isn't a PAM request" };
  const check = await verify(claim).catch((error) => ({
    ok: false,
    reason: error.message,
  }));
  return check.ok ? { claim, check } : { refused: check.reason, claim };
}

function watchGone(conn, reader, withdraw) {
  void conn.closed.then(withdraw, withdraw);
  void (async () => {
    for (;;) {
      const { done } = await reader.read().catch(() => ({ done: true }));
      if (done) return withdraw();
    }
  })();
}

function decision(approve, request, signal) {
  return Promise.race([
    Promise.resolve()
      .then(() => approve(request, { signal }))
      .catch(() => 'deny'),
    new Promise((resolve) =>
      signal.addEventListener('abort', () => resolve(undefined), {
        once: true,
      })
    ),
  ]);
}

export function pamBridge(
  vm,
  {
    port = PAM_PORT,
    approve,
    verify = procfsVerifier(vm),
    stamps = createStamps(),
    timeoutMs = PAM_TIMEOUT_MS,
    readMs = PAM_READ_MS,
    now = () => Date.now(),
    timers = globalThis,
    log = () => {},
  } = {}
) {
  const live = new Map();
  const counts = {
    requests: 0,
    allowed: 0,
    denied: 0,
    refused: 0,
    stamped: 0,
    withdrawn: 0,
  };

  async function ask(conn, io, claim, check, resets) {
    const request = sudoRequest(claim, { now: now(), timeoutMs, check });
    const control = new AbortController();
    const timer = timers.setTimeout(() => control.abort('expired'), timeoutMs);
    let settled = false;
    watchGone(conn, io.reader, () => {
      if (!settled && !control.signal.aborted) control.abort('withdrawn');
    });
    live.set(request.id, request);
    await io.send({ op: 'info', text: WAITING });
    try {
      const decided = await decision(approve, request, control.signal);
      settled = true;
      if (control.signal.reason === 'withdrawn') {
        counts.withdrawn += 1;
        return conn.close();
      }
      if (control.signal.aborted) return io.reply(false, EXPIRED);
      if (!allowed(decided)) return io.reply(false, denialOf(decided));
      if (personDecided(decided) && !resets) stamps.stamp(claim);
      return io.reply(true);
    } finally {
      timers.clearTimeout(timer);
      live.delete(request.id);
    }
  }

  async function answer(conn) {
    const io = connection(conn, counts, log);
    const { claim, check, refused } = await admit(conn, io, {
      verify,
      readMs,
      timers,
    });
    if (claim) counts.requests += 1;
    if (refused) return io.refuse(refused);
    const what = asked(claim);
    if (what.flags.removeAll) stamps.clear(claim.uid);
    const resets = what.flags.reset === true || what.flags.removeAll === true;
    if (resets) stamps.forget(claim);
    if (!resets && stamps.current(claim)) {
      counts.stamped += 1;
      if (!what.validate) stamps.stamp(claim);
      return io.reply(true);
    }
    return ask(conn, io, claim, check, resets);
  }

  const listener = vm.vsock.listen(port, (conn) => {
    void answer(conn).catch((error) => {
      log(`pam: ${error.message}`);
      conn.reset();
    });
  });
  return {
    port,
    stamps,
    counts,
    pending: () => [...live.values()],
    close: () => listener.close(),
  };
}

export const TRIPLES = {
  debian: 'aarch64-linux-gnu',
  alpine: 'aarch64-linux-musl',
};

export const PAM_MODULE_DIRS = {
  debian: '/usr/lib/aarch64-linux-gnu/security',
  alpine: '/usr/lib/security',
};

export const SUDOERS_DEFAULTS = ['Defaults timestamp_timeout=0', 'Defaults passwd_tries=1'];

export const PAM_SUDO = [
  '#%PAM-1.0',
  'auth       required   pam_slicc.so',
  '@include common-account',
  '@include common-session-noninteractive',
  'session    required   pam_limits.so',
  '',
].join('\n');

export const PAM_SU = [
  '#%PAM-1.0',
  'auth       sufficient pam_rootok.so',
  'auth       required   pam_slicc.so',
  '@include common-account',
  'session    required   pam_env.so readenv=1',
  '@include common-session',
  '',
].join('\n');

export const PAM_ALPINE = [
  '#%PAM-1.0',
  'auth       required   pam_slicc.so info=tty',
  'account    required   pam_permit.so',
  'session    required   pam_permit.so',
  '',
].join('\n');

export function pamFiles(distro) {
  if (distro === 'alpine')
    return {
      '/etc/pam.d/sudo': PAM_ALPINE,
      '/etc/pam.d/sudo-i': PAM_ALPINE,
      '/etc/sudoers': [
        ...SUDOERS_DEFAULTS,
        'root ALL=(ALL:ALL) ALL',
        '%wheel ALL=(ALL:ALL) ALL',
        '',
      ].join('\n'),
    };
  return {
    '/etc/pam.d/sudo': PAM_SUDO,
    '/etc/pam.d/sudo-i': PAM_SUDO,
    '/etc/pam.d/su': PAM_SU,
    '/etc/sudoers.d/slicc': [...SUDOERS_DEFAULTS, ''].join('\n'),
  };
}

export const REMOVE = ['/etc/sudoers.d/kw-user', '/etc/doas.d/kw-user.conf'];

const WRITE = 'mkdir -p "$(dirname "$1")" && cat > "$1" && chown root:root "$1" && chmod "$2" "$1"';
export function rootRunner(vm) {
  return async (file, args, options = {}) => {
    const result = await vm.exec(file, args, { user: 'root', ...options });
    if (result.exitCode !== 0)
      throw new Error(`${[file, ...args].join(' ')}: ${result.stderr || result.exitCode}`);
    return result;
  };
}

async function sudoRs(run, online) {
  const have = await run('sh', ['-c', 'sudo --version 2>/dev/null || true']);
  if (/sudo-rs/.test(have.stdout)) return 'sudo-rs';
  if (!online) return 'missing';
  await run('sh', [
    '-c',
    '. /etc/profile.d/slicc-seven-net.sh; apk del -q doas-sudo-shim; apk add -q sudo-rs',
  ]);
  return 'sudo-rs';
}

export async function installPam(
  vm,
  { distro = 'debian', module, files = pamFiles(distro), online = false } = {}
) {
  const run = rootRunner(vm);
  const dir = PAM_MODULE_DIRS[distro] ?? PAM_MODULE_DIRS.debian;
  const sudo = distro === 'alpine' ? await sudoRs(run, online) : 'sudo';
  await run('sh', ['-c', WRITE, 'sh', `${dir}/pam_slicc.so`, '0644'], {
    input: module,
  });
  for (const [path, body] of Object.entries(files)) {
    const mode = path.startsWith('/etc/sudoers') ? '0440' : '0644';
    await run('sh', ['-c', WRITE, 'sh', path, mode], { input: body });
  }
  await run('rm', ['-f', ...REMOVE]);
  return { dir, sudo, files: Object.keys(files) };
}

export const PAM_PACKAGE = '@ai-ecoverse/unkernel-pam-slicc';

export const pamPath = (distro) =>
  TRIPLES[distro] ? `lib/${TRIPLES[distro]}/security/pam_slicc.so` : null;

export async function sudoApprovals(
  vm,
  { distro, url, approve, online, timeoutMs, fetcher = globalThis.fetch, log = () => {} }
) {
  const started = performance.now();
  try {
    const response = await fetcher(url);
    if (!response.ok) throw new Error(`${url}: ${response.status}`);
    const module = new Uint8Array(await response.arrayBuffer());
    const bridge = pamBridge(vm, {
      approve,
      ...(timeoutMs ? { timeoutMs } : {}),
      log,
    });
    const installed = await installPam(vm, { distro, module, online });
    return {
      state: 'on',
      bridge,
      installed,
      ms: Math.round(performance.now() - started),
    };
  } catch (error) {
    log(`pam: ${error.message}`);
    const locked = await rootRunner(vm)('rm', ['-f', ...REMOVE]).then(
      () => true,
      () => false
    );
    return { state: 'failed', error: error.message, locked };
  }
}
