import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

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
    try {
      const record = JSON.parse(await fs.readFile(file, 'utf8'));
      return record?.capabilityId === id ? record : null;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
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
      await fs.writeFile(temp, JSON.stringify(record, null, 2), {
        mode: 0o600, flag: 'wx',
      });
      await fs.chmod(temp, 0o640);
      await fs.rename(temp, file);
    } finally {
      await fs.unlink(temp).catch(() => {});
    }
    return record;
  }
  async function revoke(id, { at = Date.now(), reason = 'execution_ended' } = {}) {
    if (readOnly) throw Error('NOTEBOOKLM_CAPABILITY_STORE_READ_ONLY');
    const current = await get(id);
    if (!current || current.revokedAt != null) return false;
    await write({
      ...current,
      revokedAt: at,
      revokeReason: /^[a-z0-9_-]{1,64}$/.test(reason) ? reason : 'execution_ended',
    });
    return true;
  }
  return Object.freeze({
    get,
    put: write,
    revoke,
    root,
    readOnly,
  });
}
