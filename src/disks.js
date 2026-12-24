import { holdLock } from './box.js';

export const PASSWD = '/etc/passwd';
const OWN = /^kwdisk:(slicc-linux-(?:alpine|debian)-(\d+)-(.+))-v\d+$/;

export function diskOf(distro, owner) {
  if (!owner) return `slicc-linux-${distro}`;
  return owner.user ? `slicc-linux-${distro}-${owner.uid}-${owner.user}` : null;
}

function accounts(passwd) {
  const rows = passwd.split('\n').map((line) => line.split(':'));
  return new Set(rows.filter((row) => row.length > 3).map(([name, , uid]) => `${uid} ${name}`));
}

const erased = (idb, name) =>
  new Promise((resolve, reject) => {
    const request = idb.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });

export async function sweepDisks(client, { idb, locks, log = () => {} }) {
  const all = (await idb?.databases?.()) ?? [];
  const own = all.map(({ name }) => OWN.exec(name)).filter(Boolean);
  if (!own.length) return;
  const kernel = await client();
  if (kernel.users !== 'enforce') return;
  const known = accounts(await kernel.fs.readText(PASSWD));
  if (!known.has('0 root')) return;
  for (const [name, store, uid, user] of own) {
    if (known.has(`${uid} ${user}`)) continue;
    const lock = await holdLock(locks, `slicc-linux:${store}`);
    if (!lock.held) continue;
    try {
      await erased(idb, name);
      log(`deleted the Linux disk of ${user} (uid ${uid}), who is gone`);
    } finally {
      await lock.release();
    }
  }
}
