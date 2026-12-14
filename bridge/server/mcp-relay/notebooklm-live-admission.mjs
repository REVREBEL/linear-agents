import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

export async function isLiveNotebookLmJob(jobStore, principal) {
  const job = await jobStore.get(principal.jobKey).catch(() => null);
  return Boolean(job && ['launching', 'running'].includes(job.state) &&
    !job.notebooklmRevocationPending && job.notebooklmCapabilityRevokedAt == null &&
    job.notebooklmCapabilityId === principal.capabilityId &&
    job.agent === principal.agentId && job.agentSessionId === principal.agentSessionId &&
    job.organizationId === principal.tenantId && job.issueId === principal.issueId &&
    job.notebooklmCapabilityWorkerName === principal.workerName);
}

export async function startNotebookLmLiveAdmission({jobStore, socketPath, fd}) {
  const server = http.createServer(async (request, response) => {
    let allowed = false;
    try {
      if (request.method === 'POST' && request.url === '/validate') {
        let data = '';
        for await (const chunk of request) {
          data += chunk;
          if (Buffer.byteLength(data) > 8192) throw Error('invalid request');
        }
        allowed = await isLiveNotebookLmJob(jobStore, JSON.parse(data));
      }
    } catch {}
    response.writeHead(allowed ? 204 : 403, {'Cache-Control':'no-store'});
    response.end();
  });
  if (fd !== undefined) {
    if (!Number.isSafeInteger(fd) || fd < 3) throw Error('INVALID_NOTEBOOKLM_ADMISSION_FD');
    await new Promise((resolve,reject)=>{
      server.once('error',reject);
      server.listen({fd},resolve);
    });
  } else {
    if (!socketPath) throw Error('NOTEBOOKLM_ADMISSION_SOCKET_REQUIRED');
    await fs.unlink(socketPath).catch(error => {if(error.code !== 'ENOENT') throw error;});
    await new Promise((resolve,reject)=>{
      server.once('error',reject);
      server.listen(socketPath,resolve);
    });
    await fs.chmod(socketPath,0o660);
  }
  server.unref();
  return server;
}

export async function checkNotebookLmLiveAdmission(principal, {
  socketPath = '/run/notebooklm-live-admission/validate.sock',
  expectedOwnerUid = 0,
} = {}) {
  try {
    const dir = await fs.lstat(path.dirname(socketPath));
    if (!dir.isDirectory() || dir.uid !== expectedOwnerUid || (dir.mode & 0o022) !== 0) return false;
    const socket = await fs.lstat(socketPath);
    if (!socket.isSocket() || socket.uid !== expectedOwnerUid || (socket.mode & 0o007) !== 0) return false;
    return await new Promise(resolve => {
      const request = http.request({socketPath, path:'/validate', method:'POST',
        signal:AbortSignal.timeout(2000), headers:{'Content-Type':'application/json'}},
      response => {response.resume(); resolve(response.statusCode === 204);});
      request.on('error',()=>resolve(false));
      request.end(JSON.stringify(principal));
    });
  } catch {return false;}
}
