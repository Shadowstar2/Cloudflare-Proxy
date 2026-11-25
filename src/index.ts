/**
 * Shadow Proxy - Cloudflare Edge URL Relay
 *
 * Supports both Cloudflare Workers (*.workers.dev) and Cloudflare Pages (*.pages.dev).
 * - Enforces /login gate before serving static assets (run_worker_first)
 * - 1-hour sliding expiration session cookie (cf_proxy_token)
 * - Full YouTube Polymer / SPA support (forwards POST JSON API calls & headers)
 * - Native streaming HTMLRewriter without server memory buffering
 * - Byte-range streaming for YouTube media & 206 Partial Content
 */

export interface Env {
  AUTH_TOKEN?: string;
  ASSETS?: Fetcher;
}

const STATIC_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|svg|ico|css|js|mjs|woff|woff2|ttf|otf|eot|mp4|webm|mp3|ogg|wav|pdf)$/i;
const STATIC_MIME_TYPES = /^(?:image\/|font\/|video\/|audio\/|text\/css|application\/javascript|text\/javascript)/i;

function isStaticAsset(pathname: string, contentType: string | null): boolean {
  if (STATIC_EXTENSIONS.test(pathname)) {
    return true;
  }
  if (contentType && STATIC_MIME_TYPES.test(contentType)) {
    return true;
  }
  return false;
}

function parseCookies(header: string | null): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  const pairs = header.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx !== -1) {
      const key = pair.substring(0, idx).trim();
      const val = pair.substring(idx + 1).trim();
      cookies[key] = decodeURIComponent(val);
    }
  }
  return cookies;
}

function isAuthenticated(request: Request, env: Env): boolean {
  const expectedToken = env.AUTH_TOKEN ? env.AUTH_TOKEN.trim() : '';
  if (!expectedToken) {
    return true;
  }

  // 1. Authorization header (Bearer or Raw)
  const authHeader = request.headers.get('Authorization');
  if (authHeader) {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (token === expectedToken) return true;
  }

  // 2. X-Auth-Token header
  const xAuthToken = request.headers.get('X-Auth-Token');
  if (xAuthToken && xAuthToken.trim() === expectedToken) {
    return true;
  }

  // 3. Cookies
  const cookies = parseCookies(request.headers.get('Cookie'));
  if (
    cookies['cf_proxy_token'] === expectedToken ||
    cookies['auth_token'] === expectedToken
  ) {
    return true;
  }

  // 4. Query param
  try {
    const url = new URL(request.url);
    const queryToken = url.searchParams.get('token');
    if (queryToken && queryToken.trim() === expectedToken) {
      return true;
    }
  } catch {
    // ignore
  }

  return false;
}

function buildSessionCookie(token: string, isHttps: boolean): string {
  return `cf_proxy_token=${encodeURIComponent(token)}; Max-Age=3600; Path=/; HttpOnly; SameSite=Lax${isHttps ? '; Secure' : ''}`;
}

function isTopLevelNavigation(request: Request): boolean {
  const mode = request.headers.get('Sec-Fetch-Mode');
  if (mode === 'navigate') return true;
  const accept = request.headers.get('Accept') || '';
  return accept.includes('text/html');
}

function extractTargetUrl(requestUrl: URL): string | null {
  const queryUrl = requestUrl.searchParams.get('url');
  if (queryUrl) {
    let trimmed = queryUrl.trim();
    if (!/^https?:\/\//i.test(trimmed)) {
      trimmed = 'https://' + trimmed;
    }
    return trimmed;
  }

  if (requestUrl.pathname.startsWith('/proxy/')) {
    let rawPath = requestUrl.pathname.slice('/proxy/'.length);
    if (requestUrl.search) {
      rawPath += requestUrl.search;
    }
    try {
      rawPath = decodeURIComponent(rawPath);
    } catch {
      // ignore
    }
    let trimmed = rawPath.trim();
    if (!/^https?:\/\//i.test(trimmed)) {
      trimmed = 'https://' + trimmed;
    }
    return trimmed;
  }

  return null;
}

function rewriteUrl(raw: string, baseUrl: string, proxyOrigin: string): string {
  if (!raw) return raw;
  const trimmed = raw.trim();
  if (
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('javascript:') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('mailto:') ||
    trimmed.startsWith('tel:')
  ) {
    return raw;
  }
  if (
    trimmed.startsWith('/proxy?url=') ||
    trimmed.startsWith(proxyOrigin + '/proxy?url=') ||
    trimmed.startsWith('/proxy/')
  ) {
    return raw;
  }

  try {
    const resolved = new URL(trimmed, baseUrl).href;
    return `${proxyOrigin}/proxy?url=${encodeURIComponent(resolved)}`;
  } catch {
    return raw;
  }
}

function rewriteSrcset(srcset: string, baseUrl: string, proxyOrigin: string): string {
  if (!srcset) return srcset;
  const parts = srcset.split(',');
  return parts
    .map((part) => {
      const trimmed = part.trim();
      if (!trimmed) return part;
      const subParts = trimmed.split(/\s+/);
      const url = subParts[0];
      const descriptor = subParts.slice(1).join(' ');
      const rewritten = rewriteUrl(url, baseUrl, proxyOrigin);
      return descriptor ? `${rewritten} ${descriptor}` : rewritten;
    })
    .join(', ');
}

class AttributeRewriter {
  constructor(
    private attributeName: string,
    private baseUrl: string,
    private proxyOrigin: string,
    private isSrcset: boolean = false
  ) {}

  element(element: Element) {
    const attribute = element.getAttribute(this.attributeName);
    if (attribute) {
      if (this.isSrcset) {
        element.setAttribute(
          this.attributeName,
          rewriteSrcset(attribute, this.baseUrl, this.proxyOrigin)
        );
      } else {
        element.setAttribute(
          this.attributeName,
          rewriteUrl(attribute, this.baseUrl, this.proxyOrigin)
        );
      }
    }
  }
}

class HeadInjector {
  constructor(private clientScript: string) {}

  element(element: Element) {
    element.prepend(this.clientScript, { html: true });
  }
}

function generateClientScript(targetUrl: URL): string {
  return `
<!-- Shadow Proxy Runtime Interceptor -->
<base href="${targetUrl.href}">
<script data-shadow-proxy="runtime">
(function() {
  var targetUrl = ${JSON.stringify(targetUrl.href)};
  var targetOrigin = ${JSON.stringify(targetUrl.origin)};
  var proxyPrefix = window.location.origin + '/proxy?url=';

  if (navigator.serviceWorker && navigator.serviceWorker.controller) {
    navigator.serviceWorker.controller.postMessage({
      type: 'SET_TARGET_URL',
      targetUrl: targetUrl,
      targetOrigin: targetOrigin
    });
  }

  function resolveProxied(inputUrl) {
    if (!inputUrl) return inputUrl;
    var str = String(inputUrl).trim();
    if (str.startsWith(proxyPrefix) || str.startsWith('/proxy?url=')) {
      return str;
    }
    if (str.startsWith('data:') || str.startsWith('blob:') || str.startsWith('javascript:') || str.startsWith('#')) {
      return str;
    }
    try {
      var absolute = new URL(str, targetUrl).href;
      return proxyPrefix + encodeURIComponent(absolute);
    } catch (e) {
      return str;
    }
  }

  // 1. Monkey-patch fetch with credentials: 'include'
  var origFetch = window.fetch;
  window.fetch = function(resource, init) {
    init = init || {};
    init.credentials = 'include';
    if (typeof resource === 'string' || resource instanceof URL) {
      resource = resolveProxied(resource);
    } else if (resource && resource.url) {
      try {
        var proxied = resolveProxied(resource.url);
        resource = new Request(proxied, resource);
      } catch (e) {}
    }
    return origFetch.call(this, resource, init);
  };

  // 2. Monkey-patch XMLHttpRequest with withCredentials
  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url) {
    var args = Array.prototype.slice.call(arguments);
    if (url && typeof url === 'string') {
      args[1] = resolveProxied(url);
    }
    this.withCredentials = true;
    return origOpen.apply(this, args);
  };

  // 3. Monkey-patch WebSocket
  var OrigWebSocket = window.WebSocket;
  window.WebSocket = function(url, protocols) {
    try {
      if (protocols) return new OrigWebSocket(url, protocols);
      return new OrigWebSocket(url);
    } catch(err) {
      console.warn('[Shadow Proxy] WebSocket intercepted:', url, err);
      return {
        addEventListener: function(){},
        removeEventListener: function(){},
        send: function(){},
        close: function(){}
      };
    }
  };

  // 4. Monkey-patch history pushState / replaceState for SPAs (YouTube Polymer)
  var origPushState = history.pushState;
  history.pushState = function(state, unused, url) {
    if (url) {
      try {
        var absolute = new URL(url, targetUrl).href;
        targetUrl = absolute;
        url = proxyPrefix + encodeURIComponent(absolute);
      } catch(e) {}
    }
    return origPushState.call(this, state, unused, url);
  };

  var origReplaceState = history.replaceState;
  history.replaceState = function(state, unused, url) {
    if (url) {
      try {
        var absolute = new URL(url, targetUrl).href;
        targetUrl = absolute;
        url = proxyPrefix + encodeURIComponent(absolute);
      } catch(e) {}
    }
    return origReplaceState.call(this, state, unused, url);
  };

  // 5. Monkey-patch window.open
  var origOpenWin = window.open;
  window.open = function(url, target, features) {
    if (url) {
      url = resolveProxied(url);
    }
    return origOpenWin.call(this, url, target, features);
  };

  // 6. Monkey-patch navigator.sendBeacon
  if (navigator.sendBeacon) {
    var origSendBeacon = navigator.sendBeacon;
    navigator.sendBeacon = function(url, data) {
      if (url) url = resolveProxied(url);
      return origSendBeacon.call(this, url, data);
    };
  }

  // 7. Intercept anchor clicks
  document.addEventListener('click', function(e) {
    var a = e.target && e.target.closest ? e.target.closest('a') : null;
    if (a && a.href) {
      var raw = a.getAttribute('href');
      if (!raw || raw.startsWith('#') || raw.startsWith('javascript:')) return;
      if (!a.href.includes('/proxy?url=')) {
        e.preventDefault();
        try {
          var resolved = new URL(raw, targetUrl).href;
          window.location.href = proxyPrefix + encodeURIComponent(resolved);
        } catch(err) {
          window.location.href = proxyPrefix + encodeURIComponent(a.href);
        }
      }
    }
  }, true);

  // 8. Intercept form submits
  document.addEventListener('submit', function(e) {
    var form = e.target;
    if (form && form.action) {
      var rawAction = form.getAttribute('action') || '';
      try {
        var resolved = new URL(rawAction, targetUrl).href;
        form.action = proxyPrefix + encodeURIComponent(resolved);
      } catch(err) {}
    }
  }, true);
})();
</script>
`;
}

async function handleProxy(request: Request, env: Env): Promise<Response> {
  const requestUrl = new URL(request.url);
  const isHttps = requestUrl.protocol === 'https:';

  // 1. Verify Authentication
  if (!isAuthenticated(request, env)) {
    if (isTopLevelNavigation(request)) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: `/login?redirect=${encodeURIComponent(requestUrl.pathname + requestUrl.search)}`,
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        },
      });
    }
    return new Response(
      JSON.stringify({
        error: 'Unauthorized',
        message: 'Valid session required. Please authenticate at /login.',
      }),
      {
        status: 401,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
      }
    );
  }

  // 2. Handle CORS preflight
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS, HEAD',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Max-Age': '86400',
      },
    });
  }

  // 3. Extract and parse Target URL
  const targetUrlStr = extractTargetUrl(requestUrl);
  if (!targetUrlStr) {
    return new Response(
      JSON.stringify({
        error: 'Missing URL',
        message: 'Provide target URL via ?url= query parameter or path /proxy/<target-url>',
      }),
      {
        status: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
      }
    );
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(targetUrlStr);
  } catch {
    return new Response(
      JSON.stringify({ error: 'Invalid URL', url: targetUrlStr }),
      {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }

  // 4. Build upstream request headers
  const upstreamHeaders = new Headers();
  const disallowedClientHeaders = new Set([
    'host',
    'connection',
    'keep-alive',
    'cf-connecting-ip',
    'cf-ipcountry',
    'cf-ray',
    'cf-visitor',
    'x-forwarded-for',
    'x-forwarded-proto',
    'x-real-ip',
    'sec-fetch-dest',
    'sec-fetch-mode',
    'sec-fetch-site',
    'sec-fetch-user',
    'origin',
    'referer',
  ]);

  request.headers.forEach((value, key) => {
    const lowerKey = key.toLowerCase();
    if (!disallowedClientHeaders.has(lowerKey)) {
      if (lowerKey === 'cookie') {
        const cookies = parseCookies(value);
        delete cookies['cf_proxy_token'];
        delete cookies['auth_token'];
        const filteredCookie = Object.entries(cookies)
          .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
          .join('; ');
        if (filteredCookie) {
          upstreamHeaders.set('Cookie', filteredCookie);
        }
      } else if (lowerKey === 'authorization' || lowerKey === 'x-auth-token') {
        // Only strip if it matches our shared proxy token
        const expected = env.AUTH_TOKEN ? env.AUTH_TOKEN.trim() : '';
        const clean = value.replace(/^Bearer\s+/i, '').trim();
        if (expected && clean === expected) {
          // our auth token, don't forward upstream
        } else {
          upstreamHeaders.set(key, value);
        }
      } else {
        upstreamHeaders.set(key, value);
      }
    }
  });

  // Preserve Content-Type for POST/PUT requests (essential for YouTube /youtubei API)
  if (request.headers.has('content-type')) {
    upstreamHeaders.set('Content-Type', request.headers.get('content-type')!);
  }

  // Preserve Range headers for video/audio streaming (YouTube googlevideo)
  const rangeHeader = request.headers.get('Range');
  if (rangeHeader) {
    upstreamHeaders.set('Range', rangeHeader);
  }
  const ifRange = request.headers.get('If-Range');
  if (ifRange) {
    upstreamHeaders.set('If-Range', ifRange);
  }

  // Set proper Host, Origin, and Referer for target site
  upstreamHeaders.set('Host', targetUrl.host);
  upstreamHeaders.set('Origin', targetUrl.origin);
  upstreamHeaders.set('Referer', targetUrl.origin + '/');
  if (!upstreamHeaders.has('User-Agent')) {
    upstreamHeaders.set(
      'User-Agent',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
    );
  }

  const hasBody = !['GET', 'HEAD'].includes(request.method);

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetch(targetUrl.href, {
      method: request.method,
      headers: upstreamHeaders,
      body: hasBody ? request.body : undefined,
      redirect: 'manual',
    });
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    return new Response(
      JSON.stringify({
        error: 'Fetch Failed',
        targetUrl: targetUrl.href,
        detail: errorMessage,
      }),
      {
        status: 502,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
      }
    );
  }

  // 5. Build client response headers
  const responseHeaders = new Headers(upstreamResponse.headers);

  // Strip restrictive security headers
  const headersToStrip = [
    'content-security-policy',
    'content-security-policy-report-only',
    'x-frame-options',
    'cross-origin-embedder-policy',
    'cross-origin-opener-policy',
    'cross-origin-resource-policy',
  ];
  for (const header of headersToStrip) {
    responseHeaders.delete(header);
  }

  // Rewrite Location header for redirects
  const location = responseHeaders.get('location');
  if (location) {
    try {
      const resolvedRedirect = new URL(location, targetUrl.href).href;
      responseHeaders.set(
        'Location',
        `${requestUrl.origin}/proxy?url=${encodeURIComponent(resolvedRedirect)}`
      );
    } catch {
      // ignore
    }
  }

  // CORS headers
  responseHeaders.set('Access-Control-Allow-Origin', '*');
  responseHeaders.set('Access-Control-Allow-Credentials', 'true');
  responseHeaders.set('Access-Control-Expose-Headers', '*');

  // Media Range headers
  if (upstreamResponse.headers.has('accept-ranges')) {
    responseHeaders.set('accept-ranges', upstreamResponse.headers.get('accept-ranges')!);
  }
  if (upstreamResponse.headers.has('content-range')) {
    responseHeaders.set('content-range', upstreamResponse.headers.get('content-range')!);
  }

  // Cache headers for static assets
  const contentType = responseHeaders.get('content-type') || '';
  if (isStaticAsset(targetUrl.pathname, contentType)) {
    if (!responseHeaders.has('cache-control')) {
      responseHeaders.set(
        'Cache-Control',
        'public, max-age=86400, stale-while-revalidate=604800'
      );
    }
  }

  // Sliding 1-hour session renewal
  if (isTopLevelNavigation(request) && env.AUTH_TOKEN) {
    responseHeaders.set('Set-Cookie', buildSessionCookie(env.AUTH_TOKEN.trim(), isHttps));
  }

  responseHeaders.set('X-Proxied-Url', targetUrl.href);
  responseHeaders.set('X-Proxied-Origin', targetUrl.origin);

  // 6. Streaming HTMLRewriter for text/html responses
  if (contentType.includes('text/html') && upstreamResponse.body) {
    responseHeaders.delete('content-length');

    const clientScript = generateClientScript(targetUrl);
    const rewriter = new HTMLRewriter()
      .on('head', new HeadInjector(clientScript))
      .on('a', new AttributeRewriter('href', targetUrl.href, requestUrl.origin))
      .on('link', new AttributeRewriter('href', targetUrl.href, requestUrl.origin))
      .on('area', new AttributeRewriter('href', targetUrl.href, requestUrl.origin))
      .on('script', new AttributeRewriter('src', targetUrl.href, requestUrl.origin))
      .on('img', new AttributeRewriter('src', targetUrl.href, requestUrl.origin))
      .on('img', new AttributeRewriter('srcset', targetUrl.href, requestUrl.origin, true))
      .on('iframe', new AttributeRewriter('src', targetUrl.href, requestUrl.origin))
      .on('form', new AttributeRewriter('action', targetUrl.href, requestUrl.origin))
      .on('video', new AttributeRewriter('src', targetUrl.href, requestUrl.origin))
      .on('video', new AttributeRewriter('poster', targetUrl.href, requestUrl.origin))
      .on('audio', new AttributeRewriter('src', targetUrl.href, requestUrl.origin))
      .on('source', new AttributeRewriter('src', targetUrl.href, requestUrl.origin))
      .on('source', new AttributeRewriter('srcset', targetUrl.href, requestUrl.origin, true))
      .on('track', new AttributeRewriter('src', targetUrl.href, requestUrl.origin))
      .on('embed', new AttributeRewriter('src', targetUrl.href, requestUrl.origin));

    return rewriter.transform(
      new Response(upstreamResponse.body, {
        status: upstreamResponse.status,
        statusText: upstreamResponse.statusText,
        headers: responseHeaders,
      })
    );
  }

  // Stream directly for non-HTML (JSON APIs, media ranges, images, scripts)
  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: responseHeaders,
  });
}

async function handleAuth(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const isHttps = url.protocol === 'https:';

  // GET /api/auth/status
  if (url.pathname === '/api/auth/status') {
    const authRequired = Boolean(env.AUTH_TOKEN && env.AUTH_TOKEN.trim().length > 0);
    const authenticated = isAuthenticated(request, env);
    return new Response(
      JSON.stringify({ authenticated, authRequired }),
      {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        },
      }
    );
  }

  // POST /api/auth (unlock)
  if (request.method === 'POST') {
    let token = '';
    const contentType = request.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      try {
        const body = (await request.json()) as { token?: string };
        token = body.token || '';
      } catch {
        // ignore
      }
    } else {
      const formData = await request.formData();
      token = (formData.get('token') as string) || '';
    }

    const expected = env.AUTH_TOKEN ? env.AUTH_TOKEN.trim() : '';
    if (!expected || token.trim() === expected) {
      return new Response(
        JSON.stringify({ ok: true, message: 'Authentication successful' }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': buildSessionCookie(token.trim(), isHttps),
          },
        }
      );
    }

    return new Response(
      JSON.stringify({ ok: false, error: 'Incorrect passphrase' }),
      {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }

  // POST /api/auth/logout
  if (url.pathname === '/api/auth/logout') {
    return new Response(
      JSON.stringify({ ok: true, message: 'Logged out' }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Set-Cookie': `cf_proxy_token=; Path=/; Max-Age=0; HttpOnly${isHttps ? '; Secure' : ''}`,
        },
      }
    );
  }

  return new Response('Not Found', { status: 404 });
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const isHttps = url.protocol === 'https:';

    // 1. Allowed Public Routes (login, auth API, public assets)
    if (url.pathname === '/login' || url.pathname === '/login.html') {
      if (env.ASSETS) {
        const loginReq = new Request(new URL('/login.html', request.url).href, request);
        return env.ASSETS.fetch(loginReq);
      }
      return new Response('Login page not found', { status: 404 });
    }

    if (url.pathname.startsWith('/api/auth')) {
      return handleAuth(request, env);
    }

    // 2. /proxy Route
    if (url.pathname === '/proxy' || url.pathname.startsWith('/proxy/')) {
      return handleProxy(request, env);
    }

    // 3. Root / index.html Access Enforcement
    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (!isAuthenticated(request, env)) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: '/login',
            'Cache-Control': 'no-store, no-cache, must-revalidate',
          },
        });
      }

      // Serve index.html with sliding session renewal
      if (env.ASSETS) {
        const assetRes = await env.ASSETS.fetch(request);
        const newHeaders = new Headers(assetRes.headers);
        newHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        if (env.AUTH_TOKEN) {
          newHeaders.set('Set-Cookie', buildSessionCookie(env.AUTH_TOKEN.trim(), isHttps));
        }
        return new Response(assetRes.body, {
          status: assetRes.status,
          statusText: assetRes.statusText,
          headers: newHeaders,
        });
      }
    }

    // 4. Static Assets & Other Routes
    // If not authenticated and attempting to view non-public routes, redirect
    if (!isAuthenticated(request, env)) {
      if (url.pathname === '/favicon.ico' || url.pathname === '/sw.js') {
        if (env.ASSETS) return env.ASSETS.fetch(request);
      }
      if (isTopLevelNavigation(request)) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: '/login',
            'Cache-Control': 'no-store, no-cache, must-revalidate',
          },
        });
      }
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Not Found', { status: 404 });
  },
};
