/**
 * Shadow Proxy service worker.
 * It keeps no asset cache and routes only requests that are not already on /proxy/.
 */
const activeTargetByClient = new Map();
const LOCAL_PATHS = new Set([
  '/', '/index.html', '/login', '/login.html', '/browse', '/browse.html', '/sw.js', '/favicon.ico'
]);

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('message', (event) => {
  const source = event.source;
  const data = event.data;
  if (data && data.type === 'SET_TARGET_URL' && data.targetUrl && source && source.id) {
    activeTargetByClient.set(source.id, data.targetUrl);
  }
});

function isProxyPath(pathname) {
  return pathname.startsWith('/proxy/');
}

function isLocalPath(pathname) {
  return LOCAL_PATHS.has(pathname) || pathname.startsWith('/api/auth') || pathname === '/proxy';
}

function getActiveTarget(event, request) {
  if (event.clientId && activeTargetByClient.has(event.clientId)) {
    try { return new URL(activeTargetByClient.get(event.clientId)); } catch {}
  }
  try {
    const referrer = new URL(request.headers.get('Referer') || '');
    const queryTarget = referrer.searchParams.get('url');
    if (queryTarget) return new URL(queryTarget);
    if (isProxyPath(referrer.pathname)) return new URL(referrer.pathname.slice('/proxy/'.length) + referrer.search);
  } catch {}
  return null;
}

function pathForProxy(target) {
  return new URL('/proxy/' + target.href, self.location.origin).href;
}

function proxyRequestOptions(request) {
  const options = {
    method: request.method,
    headers: request.headers,
    credentials: 'include',
    cache: 'no-store',
    mode: 'cors'
  };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    options.body = request.body;
    options.duplex = 'half';
  }
  return options;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const requestUrl = new URL(request.url);
  const proxyOrigin = self.location.origin;

  if (requestUrl.origin === proxyOrigin && (isLocalPath(requestUrl.pathname) || isProxyPath(requestUrl.pathname))) return;

  let target;
  if (requestUrl.origin !== proxyOrigin) {
    target = requestUrl;
  } else {
    const activeTarget = getActiveTarget(event, request);
    if (!activeTarget) return;
    target = new URL(requestUrl.pathname + requestUrl.search, activeTarget);
  }

  const proxyTarget = pathForProxy(target);
  if (request.mode === 'navigate') {
    const status = request.method === 'POST' ? 307 : 302;
    event.respondWith(Promise.resolve(new Response(null, {
      status,
      headers: { Location: proxyTarget, 'Cache-Control': 'no-store' }
    })));
    return;
  }

  event.respondWith(fetch(new Request(proxyTarget, proxyRequestOptions(request))));
});
