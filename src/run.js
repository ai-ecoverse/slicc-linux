import { refuse } from '@ai-ecoverse/slicc-runtime/page';
import { guestPath } from '@ai-ecoverse/slicc-runtime/paths';
import { exitOf, guestUser, launchPlan, linuxEnv } from './paths.js';

export const FORWARDED = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'SIGUSR1', 'SIGUSR2'];

async function pump(stream, write) {
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    if (value.length) await write(value);
  }
}

async function feed(stdin, child, tty) {
  const writer = tty ? null : child.stdin.getWriter();
  const reader = stdin.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (tty) await child.write(value);
      else await writer.write(value);
    }
  } finally {
    await writer?.close().catch(() => {});
  }
}

function wire(request, child) {
  request.on('signal', (name) => {
    if (FORWARDED.includes(name)) child.kill(name);
  });
  request.on('resize', (size) => {
    if (size?.cols && size?.rows) child.resize?.(size.cols, size.rows);
  });
  request.on('close', () => {
    child.kill('SIGHUP');
    void Promise.resolve(child.close?.()).catch(() => {});
  });
}

export async function spawnIn(target, request, { box64, now }) {
  const plan = launchPlan({ ...request, box64 }, target);
  const began = now();
  const child = await target.vm.spawn(plan.file, plan.args, plan.options);
  return { child, plan, spawnMs: Math.round(now() - began) };
}

export async function runChild(request, child, info = {}) {
  wire(request, child);
  request.started({ pid: child.pid, ...info });
  const tty = Boolean(request.tty);
  const outputs = tty
    ? [pump(child.output, request.stdout)]
    : [pump(child.stdout, request.stdout), pump(child.stderr, request.stderr)];
  if (request.stdin) void feed(request.stdin, child, tty).catch(() => {});
  const end = await child.ended.catch((error) => ({ type: 'error', error }));
  await Promise.allSettled(outputs);
  if (end.type === 'error')
    throw end.error instanceof Error ? end.error : new Error(String(end.error));
  return exitOf(end);
}

export function runner(linux, { now = () => performance.now() } = {}) {
  return async function run(request) {
    guestUser(request.stamp, request.argv0);
    const asked = now();
    const picked = await linux.pick(request);
    if (picked.refused) throw refuse(picked.refused);
    const { choice, installed } = picked;
    const box = await linux.boxFor(choice.distro, installed);
    return linux.hold(choice.distro, async () => {
      const target = await box.start();
      if (choice.box64 && !target.layers.box64)
        throw refuse(`${request.argv0}: box64 is installed, but the Linux box couldn't mount it\n`);
      const waitMs = Math.round(now() - asked);
      const { child, spawnMs } = await spawnIn(target, request, {
        box64: choice.box64,
        now,
      });
      return runChild(request, child, {
        waitMs,
        spawnMs,
        distro: choice.distro,
      });
    });
  };
}

export function guestApi(linux, box, target, distro) {
  const map = (path) => guestPath(path, target.shared);
  const held = (work) => linux.hold(distro, work);
  return {
    distro,
    info: box.info,
    layers: { ...target.layers },
    data: target.data,
    vm: target.vm,
    async spawn(file, args = [], options = {}) {
      const release = linux.retain(distro);
      try {
        const child = await target.vm.spawn(file, args, options);
        void Promise.resolve(child.ended)
          .finally(release)
          .catch(() => {});
        return child;
      } catch (error) {
        release();
        throw error;
      }
    },
    exec: (file, args = [], options = {}) => held(() => target.vm.exec(file, args, options)),
    path: map,
    user: (stamp) => guestUser(stamp),
    env: (env = {}) => ({ ...linuxEnv(env, map), ...target.env }),
    restart: () => box.stop(),
  };
}
