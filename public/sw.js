/**
 * Shadow Proxy - Browser Service Worker (sw.js)
 *
 * Intercepts GET, POST, PUT, DELETE requests and routes them through /proxy.
 * - Captures root-relative requests (/youtubei/*, /s/*, /videoplayback)
 * - Captures cross-origin requests (*.googlevideo.com, *.ytimg.com)
 * - Always sends credentials: 'include' so cf_proxy_token cookie is attached
 */

const SW_VERSION = 'v2.1.0';
const clientTargetMap = new Map();
let lastActiveTargetUrl = 'https://www.youtube.com';

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SET_TARGET_URL') {
    if (event.data.targetUrl) {
      lastActiveTargetUrl = event.data.targetUrl;
      if (event.source && event.source.id) {
        clientTargetMap.set(event.source.id, event.data.targetUrl);
      }
    }
  }
});

const LOCAL_ROUTES = new Set([
  '/',
  '/index.html',
  '/login',
  '/login.html',
  '/sw.js',
  '/favicon.ico',
]);

function isLocalAppRoute(pathname) {
  if (LOCAL_ROUTES.has(pathname)) return true;
  if (pathname.startsWith('/api/auth')) return true;
  if (pathname === '/proxy' || pathname.startsWith('/proxy/')) return true;
  return false;
}

function extractTargetFromReferer(referer) {
  if (!referer) return null;
  try {
    const refUrl = new URL(referer);
    const u = refUrl.searchParams.get('url');
    if (u) return u;
  } catch (e) {}
  return null;
}

function buildFetchOptions(req) {
  const options = {
    method: req.method,
    headers: req.headers,
    credentials: 'include', // Guarantees cf_proxy_token session cookie is forwarded
    mode: 'cors',
  };

  if (!['GET', 'HEAD'].includes(req.method)) {
    options.body = req.body;
    // @ts-ignore
    options.duplex = 'half';
  }

  return options;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const currentOrigin = self.location.origin;

  if (!req.url.startsWith('http://') && !req.url.startsWith('https://')) {
    return;
  }

  const reqUrl = new URL(req.url);

  // CASE 1: Request made to current proxy origin
  if (reqUrl.origin === currentOrigin) {
    if (isLocalAppRoute(reqUrl.pathname)) {
      if (reqUrl.pathname === '/proxy' || reqUrl.pathname.startsWith('/proxy/')) {
        let targetUrl = reqUrl.searchParams.get('url');
        if (!targetUrl && reqUrl.pathname.startsWith('/proxy/')) {
          targetUrl = decodeURIComponent(reqUrl.pathname.slice('/proxy/'.length));
        }

        if (targetUrl) {
          lastActiveTargetUrl = targetUrl;
          if (event.clientId) clientTargetMap.set(event.clientId, targetUrl);
          if (event.resultingClientId) clientTargetMap.set(event.resultingClientId, targetUrl);
        }
      }
      return; // Direct pass-through
    }

    // Rogue root-relative requests (e.g. /youtubei/v1/browse, /s/player/..., /videoplayback)
    event.respondWith(
      (async () => {
        let activeTarget = null;
        if (event.clientId && clientTargetMap.has(event.clientId)) {
          activeTarget = clientTargetMap.get(event.clientId);
        }
        if (!activeTarget) {
          activeTarget = extractTargetFromReferer(req.headers.get('Referer'));
        }
        if (!activeTarget) {
          const allClients = await self.clients.matchAll();
          for (const client of allClients) {
            if (clientTargetMap.has(client.id)) {
              activeTarget = clientTargetMap.get(client.id);
              break;
            }
          }
        }
        if (!activeTarget) {
          activeTarget = lastActiveTargetUrl;
        }

        try {
          const resolved = new URL(reqUrl.pathname + reqUrl.search, activeTarget).href;
          const proxiedUrl = `${currentOrigin}/proxy?url=${encodeURIComponent(resolved)}`;
          return fetch(new Request(proxiedUrl, buildFetchOptions(req)));
        } catch (e) {
          return fetch(req);
        }
      })()
    );
    return;
  }

  // CASE 2: Cross-origin requests (*.googlevideo.com, *.ytimg.com, *.youtube.com, etc.)
  event.respondWith(
    (async () => {
      const proxiedUrl = `${currentOrigin}/proxy?url=${encodeURIComponent(req.url)}`;
      return fetch(new Request(proxiedUrl, buildFetchOptions(req)));
    })()
  );
});
