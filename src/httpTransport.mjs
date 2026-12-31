import { execFileSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);
const SYSTEM_PROXY_CACHE_TTL_MS = 30_000;

let cachedSystemProxy = null;
let cachedSystemProxyAt = 0;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  if (!h) return false;
  if (LOOPBACK_HOSTS.has(h)) return true;
  if (h.startsWith('127.')) return true;
  if (h.endsWith('.local')) return true;
  return false;
}

function normalizeProxyEntry(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  let candidate = s;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    candidate = `http://${candidate}`;
  }
  let u;
  try {
    u = new URL(candidate);
  } catch {
    return null;
  }
  const protocol = u.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    return null;
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host) return null;
  const port = u.port ? Number(u.port) : (protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  let auth = '';
  if (u.username || u.password) {
    auth = `${decodeURIComponent(u.username || '')}:${decodeURIComponent(u.password || '')}`;
  }
  return { protocol, host, port, auth };
}

export function parseWindowsProxyServer(rawServer, protocol = 'https:') {
  const s = String(rawServer || '').trim();
  if (!s) return null;
  const targetProto = String(protocol || 'https:').toLowerCase().replace(/:$/, '');
  if (s.includes('=')) {
    const entries = {};
    for (const part of s.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim().toLowerCase();
      const v = part.slice(idx + 1).trim();
      if (v) entries[k] = v;
    }
    const chosen = entries[targetProto] || (targetProto === 'https' ? entries.http : null) || entries.socks || '';
    if (!chosen) return null;
    if (/^socks/i.test(chosen) || (!entries[targetProto] && !entries.http && entries.socks === chosen)) {
      return null;
    }
    return normalizeProxyEntry(chosen);
  }
  return normalizeProxyEntry(s);
}

export function hostMatchesBypass(hostname, bypassList) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (isLoopbackHost(host)) return true;
  if (!bypassList) return false;

  const items = Array.isArray(bypassList)
    ? bypassList
    : String(bypassList).split(/[;,]+/);

  for (const rawItem of items) {
    const item = String(rawItem || '').trim().toLowerCase();
    if (!item) continue;
    if (item === '*') return true;
    if (item === '<local>') {
      if (!host.includes('.')) return true;
      continue;
    }
    const cleaned = item.replace(/:\d+$/, '');
    if (cleaned.startsWith('*.')) {
      const suffix = cleaned.slice(1);
      if (host.endsWith(suffix) && host.length > suffix.length) return true;
    } else if (cleaned.includes('*')) {
      const escaped = cleaned.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      if (new RegExp(`^${escaped}$`, 'i').test(host)) return true;
    } else if (cleaned.startsWith('.')) {
      if (host === cleaned.slice(1) || host.endsWith(cleaned)) return true;
    } else {
      if (host === cleaned || host.endsWith(`.${cleaned}`)) return true;
    }
  }
  return false;
}

function readSystemProxyUncached() {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync(
        'reg.exe',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { encoding: 'utf8', timeout: 1500, windowsHide: true }
      );
      let enabled = false;
      let server = '';
      let bypass = '';
      for (const line of out.split(/\r?\n/)) {
        const mEnable = line.match(/^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i);
        if (mEnable) {
          const val = mEnable[1].toLowerCase().startsWith('0x')
            ? parseInt(mEnable[1], 16)
            : parseInt(mEnable[1], 10);
          enabled = val === 1;
          continue;
        }
        const mServer = line.match(/^\s*ProxyServer\s+REG_SZ\s+(.+)$/i);
        if (mServer) {
          server = mServer[1].trim();
          continue;
        }
        const mBypass = line.match(/^\s*ProxyOverride\s+REG_SZ\s+(.+)$/i);
        if (mBypass) {
          bypass = mBypass[1].trim();
        }
      }
      if (!enabled || !server) return null;
      return { source: 'windows', server, bypass };
    }

    if (process.platform === 'darwin') {
      const out = execFileSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 1500 });
      const map = {};
      const exceptions = [];
      let inExceptions = false;
      for (const line of out.split(/\r?\n/)) {
        if (inExceptions) {
          if (line.trim() === '}') {
            inExceptions = false;
            continue;
          }
          const em = line.match(/^\s*\d+\s*:\s*(.+)$/);
          if (em) exceptions.push(em[1].trim());
          continue;
        }
        if (/^\s*ExceptionsList\s*:\s*<array>\s*\{/.test(line)) {
          inExceptions = true;
          continue;
        }
        const kv = line.match(/^\s*([A-Za-z0-9_]+)\s*:\s*(.+)$/);
        if (kv) map[kv[1]] = kv[2].trim();
      }
      const httpsEnabled = map.HTTPSEnable === '1' && map.HTTPSProxy && map.HTTPSPort;
      const httpEnabled = map.HTTPEnable === '1' && map.HTTPProxy && map.HTTPPort;
      if (!httpsEnabled && !httpEnabled) return null;
      return {
        source: 'darwin',
        https: httpsEnabled ? `${map.HTTPSProxy}:${map.HTTPSPort}` : '',
        http: httpEnabled ? `${map.HTTPProxy}:${map.HTTPPort}` : '',
        bypass: exceptions.join(';'),
      };
    }
  } catch {
    return null;
  }
  return null;
}

function getSystemProxy() {
  const now = Date.now();
  if (cachedSystemProxyAt > 0 && now - cachedSystemProxyAt < SYSTEM_PROXY_CACHE_TTL_MS) {
    return cachedSystemProxy;
  }
  cachedSystemProxy = readSystemProxyUncached();
  cachedSystemProxyAt = now;
  return cachedSystemProxy;
}

export function resolveProxyForUrl(targetUrl, { env = process.env, systemProxyOverride } = {}) {
  let u;
  try {
    u = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  } catch {
    return null;
  }
  const proto = u.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:') return null;
  if (isLoopbackHost(u.hostname)) return null;

  const noProxyEnv = env?.NO_PROXY || env?.no_proxy || '';
  if (noProxyEnv && hostMatchesBypass(u.hostname, noProxyEnv)) {
    return null;
  }

  const envCandidates = proto === 'https:'
    ? [env?.HTTPS_PROXY, env?.https_proxy, env?.ALL_PROXY, env?.all_proxy, env?.HTTP_PROXY, env?.http_proxy]
    : [env?.HTTP_PROXY, env?.http_proxy, env?.ALL_PROXY, env?.all_proxy];

  for (const raw of envCandidates) {
    if (!raw || !String(raw).trim()) continue;
    const parsed = normalizeProxyEntry(raw);
    if (parsed) return parsed;
    if (/^socks/i.test(String(raw).trim())) return null;
  }

  const sysProxy = systemProxyOverride !== undefined ? systemProxyOverride : getSystemProxy();
  if (!sysProxy) return null;

  if (sysProxy.bypass && hostMatchesBypass(u.hostname, sysProxy.bypass)) {
    return null;
  }

  if (sysProxy.source === 'windows' || typeof sysProxy.server === 'string') {
    return parseWindowsProxyServer(sysProxy.server, proto);
  }

  if (sysProxy.source === 'darwin') {
    const chosen = proto === 'https:' ? (sysProxy.https || sysProxy.http) : sysProxy.http;
    return chosen ? normalizeProxyEntry(chosen) : null;
  }

  return null;
}

function makeTimeoutError() {
  const err = new Error('The operation was aborted due to timeout');
  err.name = 'TimeoutError';
  return err;
}

function makeResponseObject({ status, statusText, rawHeaders, buffer }) {
  const headers = new Headers();
  if (rawHeaders && typeof rawHeaders === 'object') {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, String(item));
      } else {
        headers.set(k, String(v));
      }
    }
  }
  const ok = status >= 200 && status < 300;
  return {
    ok,
    status,
    statusText: statusText || '',
    headers,
    async text() {
      return buffer.toString('utf8');
    },
    async json() {
      return JSON.parse(buffer.toString('utf8'));
    },
    async arrayBuffer() {
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    },
  };
}

function normalizeHeadersObject(headers) {
  const out = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((v, k) => { out[k.toLowerCase()] = v; });
    return out;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || v === null) continue;
    out[k.toLowerCase()] = String(v);
  }
  return out;
}

function normalizeBodyBuffer(body) {
  if (body === undefined || body === null) return null;
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  return Buffer.from(String(body), 'utf8');
}

function stripAuthHeadersOnCrossOrigin(headersObj) {
  const next = { ...headersObj };
  delete next.authorization;
  delete next.cookie;
  return next;
}

function sendViaHttpProxy(targetUrl, proxy, { method, headers, bodyBuf, remainingMs }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let connectReq = null;
    let upstreamReq = null;
    let tunnelSocket = null;
    let tlsSocket = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
    };

    const fail = (err, isProxyConnectError = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { upstreamReq?.destroy(); } catch {}
      try { tlsSocket?.destroy(); } catch {}
      try { tunnelSocket?.destroy(); } catch {}
      try { connectReq?.destroy(); } catch {}
      if (isProxyConnectError && err && typeof err === 'object') {
        err._isProxyConnectError = true;
      }
      reject(err);
    };

    const succeed = (resp) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(resp);
    };

    const timer = setTimeout(() => {
      fail(makeTimeoutError(), false);
    }, Math.max(100, remainingMs));

    const proxyHeaders = {};
    if (proxy.auth) {
      proxyHeaders['proxy-authorization'] = `Basic ${Buffer.from(proxy.auth, 'utf8').toString('base64')}`;
    }

    const reqHeaders = { ...headers };
    if (bodyBuf && reqHeaders['content-length'] === undefined) {
      reqHeaders['content-length'] = String(bodyBuf.length);
    }

    const isHttpsTarget = targetUrl.protocol === 'https:';
    const port = targetUrl.port ? Number(targetUrl.port) : (isHttpsTarget ? 443 : 80);

    const handleUpstreamResponse = (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        succeed({
          status: res.statusCode || 0,
          statusText: res.statusMessage || '',
          rawHeaders: res.headers,
          buffer: Buffer.concat(chunks),
        });
      });
      res.on('error', (err) => fail(err, false));
    };

    if (!isHttpsTarget) {
      upstreamReq = http.request(
        {
          host: proxy.host,
          port: proxy.port,
          method,
          path: targetUrl.toString(),
          headers: {
            ...reqHeaders,
            ...proxyHeaders,
            host: targetUrl.host,
          },
          agent: false,
        },
        handleUpstreamResponse
      );
      upstreamReq.on('error', (err) => {
        const code = err?.code || '';
        const isProxyErr = ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH', 'ETIMEDOUT'].includes(code);
        fail(err, isProxyErr);
      });
      if (bodyBuf) upstreamReq.write(bodyBuf);
      upstreamReq.end();
      return;
    }

    const connectAuthority = `${targetUrl.hostname}:${port}`;
    connectReq = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: connectAuthority,
      headers: {
        host: connectAuthority,
        ...proxyHeaders,
      },
      agent: false,
    });

    connectReq.on('connect', (res, socket, head) => {
      tunnelSocket = socket;
      if (settled) {
        try { socket.destroy(); } catch {}
        return;
      }
      if (res.statusCode !== 200) {
        try { socket.destroy(); } catch {}
        const err = new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`);
        err.code = 'PROXY_CONNECT_FAILED';
        fail(err, true);
        return;
      }
      if (head && head.length > 0) {
        socket.unshift(head);
      }

      tlsSocket = tls.connect({
        socket,
        servername: targetUrl.hostname.replace(/^\[|\]$/g, ''),
      });
      tlsSocket.on('error', (err) => fail(err, false));

      upstreamReq = https.request(
        {
          hostname: targetUrl.hostname.replace(/^\[|\]$/g, ''),
          port,
          path: `${targetUrl.pathname || '/'}${targetUrl.search || ''}`,
          method,
          headers: {
            ...reqHeaders,
            host: targetUrl.host,
          },
          createConnection: () => tlsSocket,
          agent: false,
        },
        handleUpstreamResponse
      );
      upstreamReq.on('error', (err) => fail(err, false));
      if (bodyBuf) upstreamReq.write(bodyBuf);
      upstreamReq.end();
    });

    connectReq.on('error', (err) => fail(err, true));
    connectReq.on('close', () => {
      if (!tunnelSocket && !settled) {
        const err = new Error('Proxy connection closed unexpectedly');
        err.code = 'PROXY_CLOSED';
        fail(err, true);
      }
    });
    connectReq.end();
  });
}

function isRedirectStatus(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export async function proxyFetch(
  url,
  {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = 8000,
    redirect = 'follow',
    maxRedirects = 5,
    proxyUrl,
    noFallback = false,
  } = {}
) {
  const deadline = Date.now() + Math.max(100, Number(timeoutMs) || 8000);
  const explicitProxy = proxyUrl !== undefined;
  let currentUrl = new URL(String(url));
  let currentMethod = String(method || 'GET').toUpperCase();
  let currentHeaders = normalizeHeadersObject(headers);
  let currentBody = normalizeBodyBuffer(body);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const remainingMs = Math.max(100, deadline - Date.now());
    const proxy = explicitProxy
      ? (proxyUrl ? normalizeProxyEntry(proxyUrl) : null)
      : resolveProxyForUrl(currentUrl);

    if (!proxy) {
      return fetch(currentUrl.toString(), {
        method: currentMethod,
        headers: currentHeaders,
        body: currentBody ?? undefined,
        redirect,
        signal: AbortSignal.timeout(remainingMs),
      });
    }

    let rawResp;
    try {
      rawResp = await sendViaHttpProxy(currentUrl, proxy, {
        method: currentMethod,
        headers: currentHeaders,
        bodyBuf: currentBody,
        remainingMs,
      });
    } catch (err) {
      if (err?._isProxyConnectError && !explicitProxy && !noFallback) {
        const fallbackLeft = deadline - Date.now();
        const fallbackTimeout = timeoutMs >= 3000 ? Math.max(1500, fallbackLeft) : Math.max(200, fallbackLeft);
        return fetch(currentUrl.toString(), {
          method: currentMethod,
          headers: currentHeaders,
          body: currentBody ?? undefined,
          redirect,
          signal: AbortSignal.timeout(fallbackTimeout),
        });
      }
      throw err;
    }

    const location = rawResp.rawHeaders?.location;
    if (redirect === 'follow' && isRedirectStatus(rawResp.status) && location && hop < maxRedirects) {
      const nextUrl = new URL(String(location), currentUrl);
      if (nextUrl.origin !== currentUrl.origin) {
        currentHeaders = stripAuthHeadersOnCrossOrigin(currentHeaders);
      }
      if (
        rawResp.status === 303 ||
        ((rawResp.status === 301 || rawResp.status === 302) && currentMethod === 'POST')
      ) {
        currentMethod = 'GET';
        currentBody = null;
        delete currentHeaders['content-length'];
        delete currentHeaders['content-type'];
      }
      currentUrl = nextUrl;
      continue;
    }

    return makeResponseObject(rawResp);
  }

  throw new Error('Too many redirects');
}
