/**
 * Browser Service Worker (sw.js)
 *
 * Intercepts network requests and rewrites relative and absolute URLs
 * to pass through the Cloudflare Worker `/proxy` endpoint.
 *
 * Resolves rogue root-relative requests (e.g. YouTube's `/s/player/...` or `/youtubei/...`)
 * against the active tab's proxied origin (tracked via client ID or Referer header).
 */

const SW_VERSION = 'v2.0.0';
const clientTargetMap = new Map();
let lastActiveTargetUrl = null;

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Sync active target URL from window clients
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

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const currentOrigin = self.location.origin;

  // Let non-HTTP schemes pass through
  if (!req.url.startsWith('http://') && !req.url.startsWith('https://')) {
    return;
  }

  const reqUrl = new URL(req.url);

  // CASE 1: Request is directed at our own origin
  if (reqUrl.origin === currentOrigin) {
    // 1a. Standard local app files (/login, /index.html, /sw.js, /api/auth)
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
      return; // Direct pass-through to edge worker
    }

    // 1b. Rogue root-relative requests (e.g. /s/player/..., /youtubei/..., /videoplayback, /api/stats/...)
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
          // Check matching clients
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

        if (activeTarget) {
          try {
            const resolved = new URL(reqUrl.pathname + reqUrl.search, activeTarget).href;
            const proxiedUrl = `${currentOrigin}/proxy?url=${encodeURIComponent(resolved)}`;
            return fetch(new Request(proxiedUrl, req));
          } catch (e) {
            return fetch(req);
          }
        }

        return fetch(req);
      })()
    );
    return;
  }

  // CASE 2: Cross-origin requests initiated by the proxied page (e.g. CDNs, googlevideo, APIs)
  event.respondWith(
    (async () => {
      const proxiedUrl = `${currentOrigin}/proxy?url=${encodeURIComponent(req.url)}`;
      return fetch(
        new Request(proxiedUrl, {
          method: req.method,
          headers: req.headers,
          body: ['GET', 'HEAD'].includes(req.method) ? undefined : req.body,
          mode: 'cors',
          credentials: 'omit',
        })
      );
    })()
  );
});
