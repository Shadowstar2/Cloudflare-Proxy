/**
 * Shadow Proxy service worker.
 * It keeps no asset cache and routes only requests that are not already on /proxy/.
 */
const activeTargetByClient = new Map();
const LOCAL_PATHS = new Set([
  '/', '/index.html', '/login', '/login.html', '/browse', '/browse.html', '/terms', '/terms.html', '/tos', '/tos.html',
  '/changelog', '/changelog.html', '/sw.js', '/favicon.ico'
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

function unwrapTargetUrl(rawPath, proxyOrigin) {
  let value = String(rawPath || '').trim();
  for (let pass = 0; pass < 16; pass++) {
    const before = value;
    value = value.replace(/^(https?):\/(?!\/)/i, '$1://').replace(/^(https?):\/{3,}/i, '$1://');
    const absolutePrefix = proxyOrigin + '/proxy/';
    if (value.startsWith(absolutePrefix)) value = value.slice(absolutePrefix.length);
    else if (value.startsWith('/proxy/')) value = value.slice('/proxy/'.length);
    else if (value.startsWith('/proxy?url=')) {
      try { value = new URL(value, proxyOrigin).searchParams.get('url') || value; } catch {}
    } else if (value.startsWith(proxyOrigin + '/proxy?')) {
      try { value = new URL(value).searchParams.get('url') || value; } catch {}
    }
    if (!/^https?:\/\//i.test(value) && /%3a|%2f/i.test(value)) {
      try { value = decodeURIComponent(value); } catch {}
    }
    const nestedProxy = value.lastIndexOf('/proxy/http');
    if (nestedProxy >= 0) value = value.slice(nestedProxy + '/proxy/'.length);
    else {
      const lastProxy = value.lastIndexOf('/proxy/');
      const lastHttp = Math.max(value.lastIndexOf('https://'), value.lastIndexOf('http://'));
      if (lastProxy >= 0 && lastHttp > lastProxy) value = value.slice(lastHttp);
    }
    value = value.replace(/^(https?):\/(?!\/)/i, '$1://');
    if (value === before) break;
  }
  return value;
}

function isProxyPath(pathname) {
  return pathname.startsWith('/proxy/');
}

function isForcedProxyFile(pathname) {
  return /\.(?:pdf|doc|docx|xls|xlsx|ppt|pptx|epub|txt|csv|zip|rar|7z|tar|gz|json|xml|wasm)$/i.test(pathname);
}

function isLocalPath(pathname) {
  return LOCAL_PATHS.has(pathname) || pathname.startsWith('/api/auth') || pathname === '/proxy';
}

function getActiveTarget(event, request) {
  try {
    const referrer = new URL(request.headers.get('Referer') || '');
    const queryTarget = referrer.searchParams.get('url');
    if (queryTarget) return new URL(unwrapTargetUrl(queryTarget, self.location.origin));
    if (isProxyPath(referrer.pathname)) return new URL(unwrapTargetUrl(referrer.pathname + referrer.search, self.location.origin));
  } catch {}
  if (event.clientId && activeTargetByClient.has(event.clientId)) {
    try { return new URL(unwrapTargetUrl(activeTargetByClient.get(event.clientId), self.location.origin)); } catch {}
  }
  return null;
}

function pathForProxy(target, currentTarget) {
  const unwrapped = new URL(unwrapTargetUrl(target.href, self.location.origin));
  const active = currentTarget ? new URL(currentTarget.href || currentTarget) : null;
  if (active && unwrapped.hostname === self.location.hostname && !(
    unwrapped.pathname === '/' || unwrapped.pathname.startsWith('/proxy/') || unwrapped.pathname === '/proxy' ||
    unwrapped.pathname.startsWith('/login') || unwrapped.pathname.startsWith('/api/auth') || unwrapped.pathname === '/sw.js'
  )) {
    unwrapped.protocol = active.protocol;
    unwrapped.host = active.host;
  }
  return new URL('/proxy/' + unwrapped.href, self.location.origin).href;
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
  const isGitHubAsset = requestUrl.hostname === 'githubassets.com' || requestUrl.hostname.endsWith('.githubassets.com');
  const isPassiveMedia = ['image', 'audio', 'video'].includes(request.destination);

  if (requestUrl.origin === proxyOrigin && (isLocalPath(requestUrl.pathname) || isProxyPath(requestUrl.pathname))) return;
  if (isPassiveMedia && !isForcedProxyFile(requestUrl.pathname) &&
      (requestUrl.protocol === 'http:' || requestUrl.protocol === 'https:') &&
      requestUrl.origin !== proxyOrigin && !requestUrl.pathname.includes('/proxy/')) return;

  // Route external CDN requests (including GitHub module/style/worker fetches) directly;
  // resolve same-origin root-relative assets against the referring proxied document or file.
  let target;
  if (requestUrl.origin !== proxyOrigin || isGitHubAsset) {
    target = requestUrl;
  } else {
    const activeTarget = getActiveTarget(event, request);
    if (!activeTarget) return;
    target = new URL(requestUrl.pathname + requestUrl.search, activeTarget);
  }

  const activeTarget = getActiveTarget(event, request);
  const proxyTarget = pathForProxy(target, activeTarget);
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
