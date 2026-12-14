import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

export function createNotebookLmCapabilityStore({
  root = process.env.NOTEBOOKLM_CAPABILITY_DIR ||
    '/opt/state/notebooklm-capabilities',
  readOnly = false,
} = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) {
    throw TypeError('NOTEBOOKLM_CAPABILITY_STORE_PATH_REQUIRED');
  }
  const fileFor = id => {
    if (typeof id !== 'string' || !UUID.test(id)) return null;
    return path.join(root, id + '.json');
  };
  async function get(id) {
    const file = fileFor(id);
    if (!file) return null;
    let handle;
    try {
      handle = await fs.open(file,
        fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | NOFOLLOW);
      const info = await handle.stat();
      if (!info.isFile()) throw Error('NOTEBOOKLM_CAPABILITY_RECORD_NOT_REGULAR_FILE');
      const record = JSON.parse(await handle.readFile('utf8'));
      return record?.capabilityId === id ? record : null;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    } finally {
      await handle?.close();
    }
  }
  async function write(record) {
    if (readOnly) throw Error('NOTEBOOKLM_CAPABILITY_STORE_READ_ONLY');
    const file = fileFor(record?.capabilityId);
    if (!file) throw TypeError('INVALID_NOTEBOOKLM_CAPABILITY_ID');
    await fs.mkdir(root, { recursive: true, mode: 0o750 });
    const temp = path.join(root, '.' + record.capabilityId + '.' +
      randomUUID() + '.tmp');
    try {
      const handle = await fs.open(temp, fs.constants.O_WRONLY |
        fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
      try {
        await handle.writeFile(JSON.stringify(record, null, 2));
        await handle.chmod(0o640);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(temp, file);
      const directory = await fs.open(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      try { await directory.sync(); } finally { await directory.close(); }
    } finally {
      await fs.unlink(temp).catch(() => {});
    }
    return record;
  }
  const mutations = new Map();
  async function serial(id, fn) {
    const next = (mutations.get(id) || Promise.resolve()).catch(()=>{}).then(fn);
    mutations.set(id,next);
    try { return await next; } finally { if (mutations.get(id) === next) mutations.delete(id); }
  }
  async function renew(id, { at, expiresAt }) {
    return serial(id, async () => {
      const current = await get(id);
      if (!current || current.revokedAt != null || current.expiresAt <= at || expiresAt <= current.expiresAt || expiresAt > current.issuedAt + 12 * 60 * 60_000) return false;
      await write({...current, expiresAt});
      return true;
    });
  }
  async function revoke(id, { at = Date.now(), reason = 'execution_ended' } = {}) {
    if (readOnly) throw Error('NOTEBOOKLM_CAPABILITY_STORE_READ_ONLY');
    return serial(id, async () => {
    const current = await get(id);
    if (!current || current.revokedAt != null) return false;
    await write({
      ...current,
      revokedAt: at,
      jobState: 'terminal',
      revokeReason: /^[a-z0-9_-]{1,64}$/.test(reason) ? reason : 'execution_ended',
    });
    return true;
    });
  }
  async function revokeMatching(jobKey, options = {}) {
    if (readOnly) throw Error('NOTEBOOKLM_CAPABILITY_STORE_READ_ONLY');
    let names;
    try { names = await fs.readdir(root); }
    catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
    let count = 0;
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!UUID.test(id)) continue;
      const record = await get(id);
      if (record && (jobKey === null || record.jobKey === jobKey)) {
        if (await revoke(id, options)) count++;
      }
    }
    return count;
  }
  return Object.freeze({ get, put: write, renew, revoke, revokeMatching, root, readOnly });
}
