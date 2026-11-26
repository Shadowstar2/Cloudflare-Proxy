/**
 * Shadow Proxy service worker.
 * No Cache API usage: intercepted requests always go to the network through /proxy.
 */
const targetByClient = new Map();
const LOCAL_ROUTES = new Set([
  '/', '/index.html', '/login', '/login.html', '/browse', '/browse.html',
  '/sw.js', '/favicon.ico'
]);

self.addEventListener('install', (event) => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SET_TARGET_URL' && event.data.targetUrl && event.source && event.source.id) {
    targetByClient.set(event.source.id, event.data.baseHref || event.data.targetUrl);
  }
});

function isLocalRoute(pathname) {
  return LOCAL_ROUTES.has(pathname) ||
    pathname.startsWith('/api/auth') ||
    pathname === '/proxy' ||
    pathname.startsWith('/proxy/');
}

function targetFromReferer(request) {
  try {
    const referrer = new URL(request.headers.get('Referer') || '');
    const target = referrer.searchParams.get('url');
    return target ? new URL(target) : null;
  } catch {
    return null;
  }
}

function getTarget(event, request) {
  if (event.clientId && targetByClient.has(event.clientId)) {
    try { return new URL(targetByClient.get(event.clientId)); } catch {}
  }
  return targetFromReferer(request);
}

function proxyUrl(origin, target) {
  return new URL('/proxy?url=' + encodeURIComponent(target.href), origin).href;
}

function requestOptions(request) {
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
  const proxyOrigin = self.location.origin;
  const requestUrl = new URL(request.url);

  if (request.mode === 'navigate') {
    if (requestUrl.origin === proxyOrigin && isLocalRoute(requestUrl.pathname)) return;
    const targetBase = requestUrl.origin === proxyOrigin ? getTarget(event, request) : requestUrl;
    if (!targetBase) return;
    const target = requestUrl.origin === proxyOrigin
      ? new URL(requestUrl.pathname + requestUrl.search, targetBase)
      : requestUrl;
    const status = request.method === 'POST' ? 307 : 302;
    event.respondWith(Promise.resolve(new Response(null, {
      status,
      headers: {
        Location: proxyUrl(proxyOrigin, target),
        'Cache-Control': 'no-store'
      }
    })));
    return;
  }

  if (requestUrl.origin === proxyOrigin && isLocalRoute(requestUrl.pathname)) return;

  let target;
  if (requestUrl.origin !== proxyOrigin) {
    target = requestUrl;
  } else {
    const targetBase = getTarget(event, request);
    if (!targetBase) return;
    const isTargetRootPath =
      requestUrl.pathname.startsWith('/youtubei/') ||
      requestUrl.pathname.startsWith('/s/') ||
      requestUrl.pathname.startsWith('/videoplayback') ||
      requestUrl.pathname.startsWith('/api/');
    target = isTargetRootPath
      ? new URL(requestUrl.pathname + requestUrl.search, targetBase.origin)
      : new URL('.' + requestUrl.pathname + requestUrl.search, targetBase);
  }

  event.respondWith(fetch(new Request(proxyUrl(proxyOrigin, target), requestOptions(request))));
});
