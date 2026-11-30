import { certificates, proxyEnv, SEVEN_PROXY_PORT } from '@ai-ecoverse/slicc-runtime/network';

export const PROXY_PORT = SEVEN_PROXY_PORT;
export const SYNTHETIC_BASE = (198 << 24) | (18 << 16);
export const SYNTHETIC_SIZE = 1 << 17;
export const SERVER_FIRST = new Set([21, 22, 23, 25, 110, 143, 587, 3306]);
export const GUEST_CA_DIR = '/usr/local/share/ca-certificates';
export const GUEST_BUNDLE = '/etc/ssl/certs/ca-certificates.crt';
export const HEAD_MAX = 16384;

const encoder = new TextEncoder();
const latin1 = new TextDecoder('latin1');

const dotted = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');

export function syntheticNames({ base = SYNTHETIC_BASE, size = SYNTHETIC_SIZE } = {}) {
  const byName = new Map();
  const byAddress = new Map();
  let next = 0;
  return {
    address(name) {
      const key = String(name).toLowerCase().replace(/\.$/, '');
      const known = byName.get(key);
      if (known) return known;
      next = (next % (size - 2)) + 1;
      const address = dotted((base + next) >>> 0);
      const old = byAddress.get(address);
      if (old !== undefined) byName.delete(old);
      byName.set(key, address);
      byAddress.set(address, key);
      return address;
    },
    name: (address) => byAddress.get(address),
  };
}

export function streamConnection(open, ev) {
  let stream = null;
  let writer = null;
  let reader = null;
  let dead = false;
  let paused = false;
  let wake = null;
  let connected = false;
  let guestEnded = false;
  let remoteEnded = false;
  let writes = Promise.resolve();
  const early = [];
  const state = { buffered: 0 };

  const release = () => {
    dead = true;
    wake?.();
    reader?.cancel().catch(() => {});
    try {
      stream?.close();
    } catch {}
  };
  const fail = (error) => {
    if (dead) return;
    release();
    ev.onClose(error instanceof Error ? error : new Error(String(error)));
  };
  const finished = () => {
    if (dead || !guestEnded || !remoteEnded) return;
    release();
    ev.onClose(null);
  };
  const send = (data) => {
    const size = data.byteLength;
    state.buffered += size;
    writes = writes
      .then(() => (dead ? undefined : writer.write(data)))
      .then(() => {
        state.buffered -= size;
        if (!dead && state.buffered === 0) ev.onDrain();
      }, fail);
  };
  const shut = () => {
    writes = writes.then(() => (dead ? undefined : writer.close())).then(finished, fail);
  };

  async function pump() {
    for (;;) {
      while (paused && !dead) await new Promise((resolve) => (wake = resolve));
      if (dead) return;
      const { done, value } = await reader.read();
      if (dead) return;
      if (done) break;
      if (value.byteLength) ev.onData(value);
    }
    remoteEnded = true;
    ev.onEnd();
    finished();
  }

  (async () => {
    const opened = await open();
    if (dead) {
      opened.close();
      return;
    }
    stream = opened;
    writer = stream.writable.getWriter();
    reader = stream.readable.getReader();
    connected = true;
    ev.onConnect();
    for (const item of early.splice(0)) item === null ? shut() : send(item);
    await pump();
  })().catch(fail);

  return {
    write(data) {
      if (dead) return;
      const copy = data.slice();
      if (connected) send(copy);
      else early.push(copy);
    },
    end() {
      if (dead || guestEnded) return;
      guestEnded = true;
      if (connected) shut();
      else early.push(null);
    },
    destroy: release,
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
      wake?.();
      wake = null;
    },
    get buffered() {
      return state.buffered;
    },
  };
}

export function refused(ev, reason) {
  let dead = false;
  queueMicrotask(() => {
    if (!dead) ev.onClose(new Error(reason));
  });
  return {
    write() {},
    end() {},
    destroy() {
      dead = true;
    },
    pause() {},
    resume() {},
    buffered: 0,
  };
}

export function sevenBackend({ dial, serverFirst = SERVER_FIRST, names = syntheticNames() }) {
  const open = new Set();
  return {
    names,
    lookup: async (name) => [names.address(name)],
    connect({ host, port }, ev) {
      const name = names.name(host) ?? host;
      if (serverFirst.has(port))
        return refused(ev, `${name}:${port}: seven's proxy carries HTTP and TLS only`);
      const connection = streamConnection(() => dial(name, port), {
        ...ev,
        onClose(error) {
          open.delete(connection);
          ev.onClose(error);
        },
      });
      open.add(connection);
      return connection;
    },
    close() {
      for (const connection of open) connection.destroy();
      open.clear();
    },
  };
}

function headEnd(bytes) {
  for (let i = 3; i < bytes.length; i++) {
    if (bytes[i] === 10 && bytes[i - 1] === 13 && bytes[i - 2] === 10 && bytes[i - 3] === 13)
      return i + 1;
  }
  return -1;
}

function join(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

export async function readHead(reader, max = HEAD_MAX) {
  let got = new Uint8Array(0);
  for (;;) {
    const end = headEnd(got);
    if (end >= 0)
      return {
        head: latin1.decode(got.subarray(0, end)),
        rest: got.subarray(end),
      };
    if (got.length > max) throw new Error('proxy: request head too large');
    const { done, value } = await reader.read();
    if (done) return null;
    got = join(got, value);
  }
}

const HOP = /^(proxy-connection|proxy-authorization|connection|keep-alive):/i;

export function proxyTarget(head) {
  const [line, ...fields] = head.split('\r\n');
  const [method, target, version] = line.split(' ');
  if (!method || !target || !/^HTTP\/1\.[01]$/.test(version ?? '')) return null;
  if (method === 'CONNECT') {
    const match = /^\[?([^\]]+?)\]?:(\d+)$/.exec(target);
    return match ? { connect: true, host: match[1], port: Number(match[2]) } : null;
  }
  let url;
  try {
    url = new URL(target);
  } catch {
    return null;
  }
  const secure = url.protocol === 'https:';
  if (url.protocol !== 'http:' && !(secure && (!url.port || url.port === '443'))) return null;
  const kept = fields.filter((field) => field && !HOP.test(field));
  const path = `${url.pathname}${url.search}`;
  return {
    connect: false,
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: secure ? 80 : Number(url.port || 80),
    head: [`${method} ${path} ${version}`, ...kept, 'Connection: close', '', ''].join('\r\n'),
  };
}

const answer = (status, text) =>
  encoder.encode(`HTTP/1.1 ${status} ${text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);

async function reply(conn, bytes) {
  const writer = conn.writable.getWriter();
  await writer.write(bytes).catch(() => {});
  await writer.close().catch(() => {});
}

export async function proxyFront(conn, dial, serverFirst = SERVER_FIRST) {
  const reader = conn.readable.getReader();
  const asked = await readHead(reader).catch(() => null);
  const target = asked && proxyTarget(asked.head);
  if (!target) return reply(conn, answer(400, 'Bad Request'));
  if (serverFirst.has(target.port)) return reply(conn, answer(502, 'Bad Gateway'));
  let far;
  try {
    far = await dial(target.host, target.port);
  } catch {
    return reply(conn, answer(502, 'Bad Gateway'));
  }
  const toGuest = conn.writable.getWriter();
  const toFar = far.writable.getWriter();
  if (target.connect)
    await toGuest.write(encoder.encode('HTTP/1.1 200 Connection established\r\n\r\n'));
  else await toFar.write(encoder.encode(target.head));
  if (asked.rest.length) await toFar.write(asked.rest);
  toGuest.releaseLock();
  toFar.releaseLock();
  await Promise.allSettled([
    new ReadableStream({
      pull: async (controller) => {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: () => reader.cancel(),
    }).pipeTo(far.writable),
    far.readable.pipeTo(conn.writable),
  ]);
  far.close?.();
  conn.close?.();
}

export function serveProxy(vm, { dial, port = PROXY_PORT }) {
  return vm.vsock.listen(port, (conn) => void proxyFront(conn, dial).catch(() => conn.close?.()));
}

const quote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;

export const CA_ENV = {
  SSL_CERT_FILE: GUEST_BUNDLE,
  NODE_EXTRA_CA_CERTS: GUEST_BUNDLE,
  REQUESTS_CA_BUNDLE: GUEST_BUNDLE,
  PIP_CERT: GUEST_BUNDLE,
  GIT_SSL_CAINFO: GUEST_BUNDLE,
};

const exportLines = (env) =>
  Object.entries(env)
    .map(([name, value]) => `export ${name}=${quote(value)}`)
    .join('\n');

function proxyLines(port) {
  const names = Object.keys(proxyEnv(port)).join(' ');
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  return [
    `if [ -d /etc/sudoers.d ]; then echo 'Defaults env_keep += "${names}"' > /etc/sudoers.d/slicc-seven-net; chmod 0440 /etc/sudoers.d/slicc-seven-net; fi`,
    `for f in /etc/doas.conf /etc/doas.d/*.conf; do [ -f "$f" ] && ! grep -q 'setenv {[^}]*https_proxy' "$f" && sed -i -e '/^permit/{/setenv {/!s/^permit /permit setenv { } /}' -e '/^permit/s/setenv { /setenv { ${names} /' "$f"; done`,
    `if [ -d /etc/apt/apt.conf.d ]; then printf 'Acquire::http::Proxy "%s";\\nAcquire::https::Proxy "%s";\\n' http://127.0.0.1:${port} http://127.0.0.1:${port} > /etc/apt/apt.conf.d/80slicc-seven-net; fi`,
    `LISTEN=':${hex} 00000000:0000 0A'`,
    'if ! grep -q "$LISTEN" /proc/net/tcp; then',
    '  NC=$(command -v nc || echo /run/kw-lower/bin/busybox nc)',
    `  setsid $NC -lk -s 127.0.0.1 -p ${port} -e kwbox vsock connect ${port} </dev/null >/dev/null 2>&1 &`,
    'fi',
    'for i in $(seq 100); do grep -q "$LISTEN" /proc/net/tcp && break; sleep 0.1; done',
    'grep -q "$LISTEN" /proc/net/tcp',
  ];
}

export function guestScript({ pem, proxy = false, port = PROXY_PORT }) {
  const certs = certificates(pem);
  const env = { ...CA_ENV, ...(proxy ? proxyEnv(port) : {}) };
  const lines = [
    `mkdir -p ${GUEST_CA_DIR} /etc/profile.d /etc/ssl/certs`,
    `rm -f ${GUEST_CA_DIR}/slicc-seven-*.crt`,
    ...certs.map(
      (cert, i) => `printf '%s\\n' ${quote(cert)} > ${GUEST_CA_DIR}/slicc-seven-${i}.crt`
    ),
    'if command -v update-ca-certificates >/dev/null 2>&1; then update-ca-certificates >/dev/null 2>&1; fi',
    `for f in ${GUEST_CA_DIR}/slicc-seven-*.crt; do [ -e "$f" ] || continue; grep -qF "$(sed -n 2p "$f")" ${GUEST_BUNDLE} 2>/dev/null || cat "$f" >> ${GUEST_BUNDLE}; done`,
    `cat > /etc/profile.d/slicc-seven-net.sh <<'SLICC'\n${exportLines(env)}\nSLICC`,
    ...(proxy ? proxyLines(port) : []),
  ];
  return `${lines.join('\n')}\n`;
}
