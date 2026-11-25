/**
 * Shadow Proxy - Browser Service Worker (sw.js)
 *
 * Traps all navigations and subrequests inside the proxy:
 * - Intercepts all event.request.mode === 'navigate' requests
 * - Resolves dynamic assets (Cookie Clicker new Image(), new Audio(), main.js)
 *   against active tab's full base URL (e.g. orteil.dashnet.org/cookieclicker/)
 * - Captures root-relative requests (/youtubei/*, /s/*, /videoplayback, img/*, snd/*)
 * - Captures cross-origin requests (*.googlevideo.com, *.ytimg.com, *.dashnet.org)
 * - Always forwards credentials: 'include' so cf_proxy_token session cookie is attached
 */

const SW_VERSION = 'v2.3.0';
const clientTargetMap = new Map();
const clientBaseMap = new Map();
let lastActiveTargetUrl = 'https://www.youtube.com/';
let lastActiveBase = 'https://www.youtube.com/';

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
      lastActiveBase = event.data.baseHref || event.data.targetUrl;
      if (event.source && event.source.id) {
        clientTargetMap.set(event.source.id, event.data.targetUrl);
        clientBaseMap.set(event.source.id, lastActiveBase);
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

function getActiveBase(event, req) {
  let active = null;
  if (event.clientId && clientBaseMap.has(event.clientId)) {
    active = clientBaseMap.get(event.clientId);
  }
  if (!active && event.clientId && clientTargetMap.has(event.clientId)) {
    active = clientTargetMap.get(event.clientId);
  }
  if (!active) {
    active = extractTargetFromReferer(req.headers.get('Referer'));
  }
  return active || lastActiveBase || lastActiveTargetUrl;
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

  // 1. Intercept ALL navigation requests to ensure they remain inside /proxy
  if (req.mode === 'navigate') {
    if (reqUrl.origin === currentOrigin) {
      if (
        reqUrl.pathname === '/login' ||
        reqUrl.pathname === '/login.html' ||
        reqUrl.pathname === '/' ||
        reqUrl.pathname === '/index.html' ||
        reqUrl.pathname === '/proxy' ||
        reqUrl.pathname.startsWith('/proxy/')
      ) {
        return; // Allow local landing/login or existing proxy navigation
      }

      // Rogue local navigation (e.g. user clicked relative link on current origin)
      event.respondWith(
        (async () => {
          const activeBase = getActiveBase(event, req);
          try {
            const resolved = new URL(reqUrl.pathname + reqUrl.search, activeBase).href;
            return Response.redirect(`${currentOrigin}/proxy?url=${encodeURIComponent(resolved)}`, 302);
          } catch (e) {
            return fetch(req);
          }
        })()
      );
      return;
    } else {
      // Cross-origin navigation (user clicked external link that escaped)
      event.respondWith(
        (async () => {
          return Response.redirect(`${currentOrigin}/proxy?url=${encodeURIComponent(req.url)}`, 302);
        })()
      );
      return;
    }
  }

  // 2. Subresource requests on current origin
  if (reqUrl.origin === currentOrigin) {
    if (isLocalAppRoute(reqUrl.pathname)) {
      if (reqUrl.pathname === '/proxy' || reqUrl.pathname.startsWith('/proxy/')) {
        let targetUrl = reqUrl.searchParams.get('url');
        if (!targetUrl && reqUrl.pathname.startsWith('/proxy/')) {
          targetUrl = decodeURIComponent(reqUrl.pathname.slice('/proxy/'.length));
        }

        if (targetUrl) {
          lastActiveTargetUrl = targetUrl;
          lastActiveBase = targetUrl;
          if (event.clientId) {
            clientTargetMap.set(event.clientId, targetUrl);
            clientBaseMap.set(event.clientId, targetUrl);
          }
          if (event.resultingClientId) {
            clientTargetMap.set(event.resultingClientId, targetUrl);
            clientBaseMap.set(event.resultingClientId, targetUrl);
          }
        }
      }
      return; // Direct pass-through
    }

    // Dynamic assets & rogue root-relative requests (Cookie Clicker main.js/images or YouTube /youtubei/...)
    event.respondWith(
      (async () => {
        const activeBase = getActiveBase(event, req);

        try {
          const baseObj = new URL(activeBase);
          let resolved;

          // If the path is a well-known site root API, resolve to origin
          if (
            reqUrl.pathname.startsWith('/youtubei/') ||
            reqUrl.pathname.startsWith('/s/') ||
            reqUrl.pathname.startsWith('/videoplayback') ||
            reqUrl.pathname.startsWith('/api/') ||
            reqUrl.pathname.startsWith(baseObj.pathname)
          ) {
            resolved = new URL(reqUrl.pathname + reqUrl.search, baseObj.origin).href;
          } else {
            // Directory-relative assets (Cookie Clicker: img/perfectCookie.png, snd/press.mp3, main.js)
            resolved = new URL('.' + reqUrl.pathname + reqUrl.search, activeBase).href;
          }

          const proxiedUrl = `${currentOrigin}/proxy?url=${encodeURIComponent(resolved)}`;
          return fetch(new Request(proxiedUrl, buildFetchOptions(req)));
        } catch (e) {
          return fetch(req);
        }
      })()
    );
    return;
  }

  // 3. Cross-origin subrequests (*.googlevideo.com, *.ytimg.com, *.dashnet.org, etc.)
  event.respondWith(
    (async () => {
      const proxiedUrl = `${currentOrigin}/proxy?url=${encodeURIComponent(req.url)}`;
      return fetch(new Request(proxiedUrl, buildFetchOptions(req)));
    })()
  );
});
