import { getCurrentPluginVersion, normalizeWorkerUrl } from './config.mjs';

export class SyncHttpError extends Error {
  constructor(message, { status = 0, code = 'NETWORK_ERROR', authError = false, reachable = false } = {}) {
    super(message);
    this.name = 'SyncHttpError';
    this.status = status;
    this.code = code;
    this.authError = authError;
    this.reachable = reachable;
  }
}

async function requestJson(url, { method = 'GET', token = '', body, timeoutMs = 6000 } = {}) {
  const headers = {
    accept: 'application/json',
    'x-fqg-client-version': getCurrentPluginVersion(),
  };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  let encodedBody;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    encodedBody = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: encodedBody,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new SyncHttpError(`无法连接同步服务: ${err?.message || String(err)}`, {
      status: 0,
      code: 'NETWORK_UNREACHABLE',
      authError: false,
      reachable: false,
    });
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok) {
    const code = data?.code || `HTTP_${res.status}`;
    const msg = data?.error || `同步服务返回 HTTP ${res.status}`;
    const authError = res.status === 401 || (res.status === 403 && ['MEMBER_REVOKED', 'UNAUTHORIZED', 'INVITE_REVOKED'].includes(code));
    throw new SyncHttpError(msg, {
      status: res.status,
      code,
      authError,
      reachable: res.status < 500,
    });
  }

  return data || { ok: true };
}

export function createSyncClient(config = {}) {
  const baseUrl = () => normalizeWorkerUrl(config.workerUrl);
  const fid = () => encodeURIComponent(String(config.familyId || '').trim());
  const token = () => String(config.token || '').trim();

  return {
    healthz(workerUrl, timeoutMs = 4000) {
      return requestJson(`${normalizeWorkerUrl(workerUrl)}/healthz`, { timeoutMs });
    },
    initFamily(workerUrl, payload, timeoutMs = 8000) {
      return requestJson(`${normalizeWorkerUrl(workerUrl)}/api/families/init`, {
        method: 'POST',
        body: payload,
        timeoutMs,
      });
    },
    joinFamily(workerUrl, familyId, payload, timeoutMs = 8000) {
      return requestJson(`${normalizeWorkerUrl(workerUrl)}/api/families/${encodeURIComponent(familyId)}/join`, {
        method: 'POST',
        body: payload,
        timeoutMs,
      });
    },
    getState(timeoutMs = 6000) {
      return requestJson(`${baseUrl()}/api/families/${fid()}/state`, {
        method: 'GET',
        token: token(),
        timeoutMs,
      });
    },
    authorize(payload, timeoutMs = 2500) {
      return requestJson(`${baseUrl()}/api/families/${fid()}/authorize`, {
        method: 'POST',
        token: token(),
        body: payload,
        timeoutMs,
      });
    },
    report(payload, timeoutMs = 4000) {
      return requestJson(`${baseUrl()}/api/families/${fid()}/report`, {
        method: 'POST',
        token: token(),
        body: payload,
        timeoutMs,
      });
    },
    heartbeat(payload = {}, timeoutMs = 3000) {
      return requestJson(`${baseUrl()}/api/families/${fid()}/heartbeat`, {
        method: 'POST',
        token: token(),
        body: payload,
        timeoutMs,
      });
    },
    createInvite(payload, timeoutMs = 6000) {
      return requestJson(`${baseUrl()}/api/families/${fid()}/invites`, {
        method: 'POST',
        token: token(),
        body: payload,
        timeoutMs,
      });
    },
    revokeInvite(code, timeoutMs = 6000) {
      return requestJson(`${baseUrl()}/api/families/${fid()}/invites/${encodeURIComponent(code)}`, {
        method: 'DELETE',
        token: token(),
        timeoutMs,
      });
    },
    removeInvite(code, timeoutMs = 6000) {
      return requestJson(`${baseUrl()}/api/families/${fid()}/invites/${encodeURIComponent(code)}?purge=1`, {
        method: 'DELETE',
        token: token(),
        timeoutMs,
      });
    },
    clearInactiveInvites(timeoutMs = 6000) {
      return requestJson(`${baseUrl()}/api/families/${fid()}/invites`, {
        method: 'DELETE',
        token: token(),
        timeoutMs,
      });
    },
    updateMember(memberId, payload, timeoutMs = 6000) {
      return requestJson(`${baseUrl()}/api/families/${fid()}/members/${encodeURIComponent(memberId)}`, {
        method: 'PATCH',
        token: token(),
        body: payload,
        timeoutMs,
      });
    },
    removeMember(memberId, timeoutMs = 6000) {
      return requestJson(`${baseUrl()}/api/families/${fid()}/members/${encodeURIComponent(memberId)}`, {
        method: 'DELETE',
        token: token(),
        timeoutMs,
      });
    },
    updatePolicy(payload, timeoutMs = 6000) {
      return requestJson(`${baseUrl()}/api/families/${fid()}/policy`, {
        method: 'PATCH',
        token: token(),
        body: payload,
        timeoutMs,
      });
    },
    arbitrate(payload, timeoutMs = 6000) {
      return requestJson(`${baseUrl()}/api/families/${fid()}/arbitrate`, {
        method: 'POST',
        token: token(),
        body: payload,
        timeoutMs,
      });
    },
    contributeQuota(payload, timeoutMs = 6000) {
      return requestJson(`${baseUrl()}/api/families/${fid()}/contribute`, {
        method: 'POST',
        token: token(),
        body: payload,
        timeoutMs,
      });
    },
    pushUpdate(payload, timeoutMs = 8000) {
      return requestJson(`${baseUrl()}/api/families/${fid()}/updates/push`, {
        method: 'POST',
        token: token(),
        body: payload,
        timeoutMs,
      });
    },
    getAudit(timeoutMs = 6000) {
      return requestJson(`${baseUrl()}/api/families/${fid()}/audit`, {
        method: 'GET',
        token: token(),
        timeoutMs,
      });
    },
  };
}
