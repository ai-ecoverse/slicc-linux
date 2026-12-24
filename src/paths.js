import { refuse } from '@ai-ecoverse/slicc-runtime/page';
import { guestEnv, guestPath, MOUNT } from '@ai-ecoverse/slicc-runtime/paths';

export const SHELLS = ['/bin/sh', '/bin/bash'];
export const BOX64_BIN = '/usr/bin/box64';
export const LINUX_RESERVED = new Set([
  'bin',
  'boot',
  'data',
  'dev',
  'etc',
  'lib',
  'lib64',
  'media',
  'mnt',
  'proc',
  'run',
  'sbin',
  'srv',
  'sys',
  'usr',
  'var',
  'os',
  '.slicc',
  '.slicc-unlinked',
  'lost+found',
]);
export const DROPPED = [
  'PATH',
  'SHELL',
  'PNPM_HOME',
  'LD_LIBRARY_PATH',
  'LD_PRELOAD',
  'OLDPWD',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'CURL_CA_BUNDLE',
  'GIT_SSL_CAINFO',
  'NODE_EXTRA_CA_CERTS',
  'REQUESTS_CA_BUNDLE',
  'PIP_CERT',
  'NODE_USE_ENV_PROXY',
  'http_proxy',
  'https_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'no_proxy',
  'NO_PROXY',
  'ALL_PROXY',
  'all_proxy',
];

export function linuxEnv(env, map) {
  const kept = Object.fromEntries(
    Object.entries(env ?? {}).filter(([name]) => !/^SLICC_[A-Z0-9_]+_URL$/.test(name))
  );
  return guestEnv(kept, map, { drop: DROPPED, add: { SLICC_LINUX: '1' } });
}

export const GUEST_UID = 1000;

export function guestUser(stamp, argv0 = 'linux') {
  if (stamp?.uid === 0) return 'root';
  if (stamp?.uid === GUEST_UID && stamp.user === 'cone') return 'user';
  throw refuse(`${argv0}: this user can't start Linux programs\n`);
}

export function bindScript(dirs, mount = MOUNT) {
  return dirs.map((dir) => `mkdir -p /${dir} && mount --bind ${mount}/${dir} /${dir}`).join(' && ');
}

export async function argv0Shell(vm, shells = SHELLS) {
  for (const shell of shells) {
    const probe = await vm
      .exec(shell, ['-c', 'exec -a sh /bin/sh -c :'])
      .catch(() => ({ exitCode: 1 }));
    if (probe.exitCode === 0) return shell;
  }
  return null;
}

function optionsOf(request, target, map, argv0) {
  const env = { ...linuxEnv(request.env, map), ...(target.env ?? {}) };
  if (request.box64)
    Object.assign(env, {
      BOX64_LOG: '0',
      BOX64_NOBANNER: '1',
      BOX64_ARG0: argv0,
    });
  const options = {
    cwd: map(typeof request.cwd === 'string' ? request.cwd : '/'),
    env,
    user: guestUser(request.stamp),
  };
  if (!request.tty) return { ...options, pty: false };
  const sized = {
    ...options,
    cols: request.tty.cols || 80,
    rows: request.tty.rows || 24,
  };
  return typeof request.env?.TERM === 'string' ? { ...sized, term: request.env.TERM } : sized;
}

export function launchPlan(request, target) {
  const map = (path) => guestPath(path, target.shared);
  const file = request.file.includes('/') ? map(request.file) : request.file;
  const args = Array.isArray(request.args) ? request.args.map(String) : [];
  const argv0 = typeof request.argv0 === 'string' ? request.argv0 : request.file;
  const options = optionsOf(request, target, map, argv0);
  if (request.box64) return { file: BOX64_BIN, args: [file, ...args], options };
  const renamed = Boolean(target.shell) && argv0 !== file && argv0 !== request.file;
  if (renamed)
    return {
      file: target.shell,
      args: ['-c', 'exec -a "$0" "$@"', argv0, file, ...args],
      options,
    };
  return { file, args, options };
}

export function exitOf(end) {
  if (end?.type === 'exit') return { code: end.code };
  if (end?.type === 'signal') return { signal: end.signal };
  return { code: 255 };
}
