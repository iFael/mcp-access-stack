// Receipt only. This service has no authority to approve deployments.
// The VM1 authority independently reads authenticated deliveries from GitHub.
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const headers = { 'Cache-Control': 'no-store' };
    if (url.pathname !== '/github/vm2-approval' || url.search) {
      return new Response(null, { status: 404, headers });
    }
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { ...headers, Allow: 'POST' } });
    }
    const event = request.headers.get('x-github-event');
    const delivery = request.headers.get('x-github-delivery') || '';
    const signature = request.headers.get('x-hub-signature-256') || '';
    const contentType = request.headers.get('content-type') || '';
    const size = request.headers.get('content-length');
    if (!['ping', 'deployment_protection_rule'].includes(event) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(delivery) ||
        !/^sha256=[0-9a-f]{64}$/.test(signature) ||
        !/^application\/json(?:;|$)/i.test(contentType) ||
        (size !== null && (!/^[0-9]{1,7}$/.test(size) || Number(size) > 1048576))) {
      return new Response(null, { status: 400, headers });
    }
    // Do not parse, store, log, forward, or trust the payload or headers.
    return new Response(null, { status: 204, headers });
  },
};
