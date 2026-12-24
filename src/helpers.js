import { refuse } from '@ai-ecoverse/slicc-runtime/page';
import { userFiles } from './userfs.js';

export const PROGRAM = '/usr/bin/linux-files';
export const LABEL = 'slicc-linux:files';
export const START_MS = 30000;
export const LEAVE_MS = 2000;
export const TAGS_MAX = 8;
export const KERNEL_DIRS = ['/proc', '/sys', '/dev'];

export function ownerOf(stamp, argv0 = 'linux') {
  const { uid, gid, user, groups = [], tag, tags } = stamp ?? {};
  if (uid === 0 || (uid === 1000 && user === 'cone')) return null;
  if (!Number.isInteger(uid) || uid < 1 || !Number.isInteger(gid))
    throw refuse(`${argv0}: this user can't start Linux programs\n`);
  const labels = tags ?? (tag === undefined ? [] : [tag]);
  return { uid, gid, user, groups: groups.filter(Number.isInteger), labels };
}

function within(promise, ms, message) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

export function fileHelpers(
  client,
  { log = () => {}, startMs = START_MS, leaveMs = LEAVE_MS } = {}
) {
  const waiting = new Set();

  async function start({ uid, gid, labels }, { FsError, hide, onGone }) {
    const files = userFiles({ FsError, hide: [...hide, ...KERNEL_DIRS], uid, gid });
    const kernel = await client();
    const spawning = kernel.spawn([PROGRAM], {
      user: uid,
      cwd: '/',
      tag: [...labels, LABEL].slice(0, TAGS_MAX),
      onStderr: (bytes) => log(`files of uid ${uid}: ${new TextDecoder().decode(bytes).trim()}`),
    });
    const entry = { uid, files, pid: spawning.then(({ pid }) => pid) };
    entry.pid.catch(() => {});
    waiting.add(entry);
    let child;
    try {
      child = await spawning;
      void child.ended.then(({ status }) => files.end(`the file program ended with ${status}`));
      await within(files.connected, startMs, "the file program didn't connect");
    } catch (error) {
      files.end(error.message);
      void child?.signal('SIGKILL').catch(() => {});
      throw error;
    } finally {
      waiting.delete(entry);
    }
    void files.closed.then(async () => {
      onGone();
      await within(child.ended, leaveMs, 'late').catch(() =>
        child.signal('SIGKILL').catch(() => {})
      );
    });
    return files.fs;
  }

  async function take(stamp) {
    for (const entry of [...waiting]) {
      if (entry.uid !== stamp?.uid) continue;
      if ((await entry.pid.catch(() => null)) !== stamp.pid || !waiting.delete(entry)) continue;
      return entry.files.conn;
    }
    return null;
  }

  return { start, take };
}
