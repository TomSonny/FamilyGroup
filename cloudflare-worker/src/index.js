import { FamilyGroupDO } from './familyDO.js';

export { FamilyGroupDO };

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function randomFamilyId() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return 'fam_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'GET' && pathname === '/healthz') {
      return jsonResponse({ ok: true, service: 'family-quota-guard-sync', version: '1.0.0' });
    }

    if (request.method === 'POST' && pathname === '/api/families/init') {
      let body = {};
      try {
        body = await request.clone().json();
      } catch {
        body = {};
      }
      const familyId = String(body.familyId || randomFamilyId()).trim();
      const stub = env.FAMILY_GROUP.get(env.FAMILY_GROUP.idFromName(familyId));

      const patchedRequest = new Request(request.url, {
        method: 'POST',
        headers: request.headers,
        body: JSON.stringify({ ...body, familyId }),
      });
      return stub.fetch(patchedRequest);
    }

    const match = pathname.match(/^\/api\/families\/([^/]+)(?:\/.*)?$/);
    if (!match) {
      return jsonResponse({ ok: false, error: `Not found: ${pathname}`, code: 'NOT_FOUND' }, 404);
    }

    const familyId = decodeURIComponent(match[1]);
    if (!familyId || familyId.length > 100) {
      return jsonResponse({ ok: false, error: 'Invalid familyId', code: 'INVALID_FAMILY_ID' }, 400);
    }

    const stub = env.FAMILY_GROUP.get(env.FAMILY_GROUP.idFromName(familyId));
    return stub.fetch(request);
  },
};
