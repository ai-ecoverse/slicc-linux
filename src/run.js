import { refuse } from '@ai-ecoverse/slicc-runtime/page';
import { guestPath } from '@ai-ecoverse/slicc-runtime/paths';
import { ownerOf } from './helpers.js';
import { exitOf, guestUser, launchPlan, linuxEnv } from './paths.js';

export const STOPPED_MS = 1000;
export const KILLED = 137;
export const LOST = 255;
const UPDATE = [
  "linux: update Windows too, so that this user's 64-bit Windows programs run:",
  '  Install / Update → Optional packages → Windows → Update, or: pnpm add -g @ai-ecoverse/slicc-windows',
  '',
].join('\n');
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
  if (end.type === 'lost') throw refuse(`${request.argv0}: the Linux box lost the program\n`, LOST);
  return exitOf(end);
}

export async function startBox(box, argv0) {
  try {
    return await box.start();
  } catch (error) {
    const why = String(error?.message ?? error).trim();
    throw refuse(`${argv0}: the Linux box couldn't start: ${why}\n`);
  }
}

async function stoppedBy(vm, waitMs) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), waitMs);
  });
  return Promise.race([vm.exited.then(() => true), late]).finally(() => clearTimeout(timer));
}

async function untilStopped(vm, argv0, work) {
  try {
    return await work();
  } catch (error) {
    if (!(await stoppedBy(vm, STOPPED_MS))) throw error;
    throw refuse(`${argv0}: the Linux box was stopped, and the program with it\n`, KILLED);
  }
}

export function runner(linux, { now = () => performance.now() } = {}) {
  return async function run(request) {
    const owner = ownerOf(request.stamp, request.argv0);
    const asked = now();
    const picked = await linux.pick(request, owner);
    if (picked.refused) throw refuse(picked.refused);
    const { choice, installed } = picked;
    const box = await linux.boxFor(choice.distro, installed, owner);
    return linux.hold(choice.distro, owner, async () => {
      const target = await startBox(box, request.argv0);
      if (choice.box64 && !target.layers.box64)
        throw refuse(`${request.argv0}: box64 is installed, but the Linux box couldn't mount it\n`);
      const waitMs = Math.round(now() - asked);
      return untilStopped(target.vm, request.argv0, async () => {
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
    });
  };
}

export function guestApi(linux, box, target, distro, owner) {
  const map = (path) => guestPath(path, target.shared);
  const held = (work) => linux.hold(distro, owner, work);
  const user = (stamp) => {
    if (ownerOf(stamp)?.uid === owner?.uid) return guestUser(stamp);
    throw refuse(owner ? "linux: this box is another user's\n" : UPDATE);
  };
  return {
    distro,
    info: box.info,
    layers: { ...target.layers },
    data: target.data,
    vm: target.vm,
    async spawn(file, args = [], { background = false, ...options } = {}) {
      const release = linux.retain(distro, owner);
      try {
        const child = await target.vm.spawn(file, args, options);
        if (background) release();
        else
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
    user,
    env: (env = {}) => ({ ...linuxEnv(env, map), ...target.env }),
    restart: () => box.stop(),
  };
}
