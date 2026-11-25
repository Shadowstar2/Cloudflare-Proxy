/**
 * Shadow Proxy - Cloudflare Edge URL Relay
 *
 * Supports both Cloudflare Workers (*.workers.dev) and Cloudflare Pages (*.pages.dev).
 * - Auto-invalidates cookies on every deploy/restart using deploy-signed cf_proxy_token
 * - 1-hour sliding session expiration
 * - Full Cookie Clicker (directory-relative URLs) & YouTube Polymer SPA support
 * - Categorized, user-friendly HTML error pages
 * - Zero-memory streaming HTMLRewriter & byte-range streaming (206)
 */

import { BUILD_DEPLOY_ID } from './version';

export interface Env {
  AUTH_TOKEN?: string;
  ASSETS?: Fetcher;
  CF_VERSION_METADATA?: {
    id: string;
    tag?: string;
  };
}

// In-memory runtime instance ID for cold restarts
const RUNTIME_INSTANCE_ID = crypto.randomUUID();

/**
 * Returns current deployment ID (from Workers version metadata, build timestamp, or cold instance)
 */
function getDeployId(env: Env): string {
  if (env.CF_VERSION_METADATA && env.CF_VERSION_METADATA.id) {
    return env.CF_VERSION_METADATA.id;
  }
  return BUILD_DEPLOY_ID || RUNTIME_INSTANCE_ID;
}

/**
 * Computes signature for deployId + authToken
 */
async function computeSignature(deployId: string, authToken: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(`shadow-proxy-sig:${deployId}:${authToken}`);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

/**
 * Generates signed session token tied to current deployId
 */
async function generateSignedSessionToken(env: Env): Promise<string> {
  const authToken = env.AUTH_TOKEN ? env.AUTH_TOKEN.trim() : '';
  const deployId = getDeployId(env);
  const sig = await computeSignature(deployId, authToken);
  return `${deployId}.${sig}`;
}

/**
 * Validates session token against current deployId and AUTH_TOKEN
 */
async function isValidSession(token: string, env: Env): Promise<boolean> {
  const expectedAuthToken = env.AUTH_TOKEN ? env.AUTH_TOKEN.trim() : '';
  if (!expectedAuthToken) {
    return true; // unrestricted access if no AUTH_TOKEN configured
  }

  if (!token || !token.includes('.')) {
    return false;
  }

  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [tokenDeployId, tokenSig] = parts;

  // Must match the CURRENT deploy/restart ID
  const currentDeployId = getDeployId(env);
  if (tokenDeployId !== currentDeployId) {
    return false;
  }

  const expectedSig = await computeSignature(currentDeployId, expectedAuthToken);
  return tokenSig === expectedSig;
}

/**
 * Checks overall request authentication (Bearer header, X-Auth-Token, or deploy-signed cookie)
 */
async function checkAuth(request: Request, env: Env): Promise<boolean> {
  const expectedToken = env.AUTH_TOKEN ? env.AUTH_TOKEN.trim() : '';
  if (!expectedToken) {
    return true;
  }

  // 1. Programmatic Authorization header
  const authHeader = request.headers.get('Authorization');
  if (authHeader) {
    const raw = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (raw === expectedToken) return true;
  }

  // 2. Programmatic X-Auth-Token header
  const xAuth = request.headers.get('X-Auth-Token');
  if (xAuth && xAuth.trim() === expectedToken) {
    return true;
  }

  // 3. Browser session cookie (cf_proxy_token)
  const cookies = parseCookies(request.headers.get('Cookie'));
  const sessionToken = cookies['cf_proxy_token'];
  if (sessionToken) {
    const valid = await isValidSession(sessionToken, env);
    if (valid) return true;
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

function buildSessionCookieHeader(token: string, isHttps: boolean): string {
  return `cf_proxy_token=${encodeURIComponent(token)}; Max-Age=3600; Path=/; HttpOnly; SameSite=Lax${isHttps ? '; Secure' : ''}`;
}

function buildExpiredCookieHeader(): string {
  return `cf_proxy_token=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`;
}

function isTopLevelNavigation(request: Request): boolean {
  const mode = request.headers.get('Sec-Fetch-Mode');
  if (mode === 'navigate') return true;
  const accept = request.headers.get('Accept') || '';
  return accept.includes('text/html');
}

/**
 * Returns full base URL ensuring directory URLs keep their trailing slash
 * (Critical for Cookie Clicker: orteil.dashnet.org/cookieclicker/)
 */
function getBaseUrlForTarget(targetUrl: URL): string {
  const path = targetUrl.pathname;
  if (!path.endsWith('/')) {
    const lastSlash = path.lastIndexOf('/');
    const lastPart = path.substring(lastSlash + 1);
    // If lastPart does not have an extension, treat as directory
    if (lastPart && !lastPart.includes('.')) {
      const clone = new URL(targetUrl.href);
      clone.pathname = clone.pathname + '/';
      return clone.href;
    }
  }
  return targetUrl.href;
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

function generateClientScript(targetUrl: URL, baseHref: string): string {
  return `
<!-- Shadow Proxy Client Runtime -->
<base href="${baseHref}">
<script data-shadow-proxy="runtime">
(function() {
  var targetUrl = ${JSON.stringify(targetUrl.href)};
  var baseHref = ${JSON.stringify(baseHref)};
  var targetOrigin = ${JSON.stringify(targetUrl.origin)};
  var proxyPrefix = window.location.origin + '/proxy?url=';

  if (navigator.serviceWorker && navigator.serviceWorker.controller) {
    navigator.serviceWorker.controller.postMessage({
      type: 'SET_TARGET_URL',
      targetUrl: targetUrl,
      baseHref: baseHref,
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
      var absolute = new URL(str, baseHref).href;
      return proxyPrefix + encodeURIComponent(absolute);
    } catch (e) {
      return str;
    }
  }

  // 1. Fetch wrapper with credentials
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

  // 2. XMLHttpRequest wrapper with withCredentials
  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url) {
    var args = Array.prototype.slice.call(arguments);
    if (url && typeof url === 'string') {
      args[1] = resolveProxied(url);
    }
    this.withCredentials = true;
    return origOpen.apply(this, args);
  };

  // 3. WebSocket interceptor
  var OrigWebSocket = window.WebSocket;
  window.WebSocket = function(url, protocols) {
    try {
      if (protocols) return new OrigWebSocket(url, protocols);
      return new OrigWebSocket(url);
    } catch(err) {
      console.warn('[Shadow Proxy] WebSocket:', url, err);
      return {
        addEventListener: function(){},
        removeEventListener: function(){},
        send: function(){},
        close: function(){}
      };
    }
  };

  // 4. History pushState / replaceState for SPAs
  var origPushState = history.pushState;
  history.pushState = function(state, unused, url) {
    if (url) {
      try {
        var absolute = new URL(url, baseHref).href;
        baseHref = absolute;
        url = proxyPrefix + encodeURIComponent(absolute);
      } catch(e) {}
    }
    return origPushState.call(this, state, unused, url);
  };

  var origReplaceState = history.replaceState;
  history.replaceState = function(state, unused, url) {
    if (url) {
      try {
        var absolute = new URL(url, baseHref).href;
        baseHref = absolute;
        url = proxyPrefix + encodeURIComponent(absolute);
      } catch(e) {}
    }
    return origReplaceState.call(this, state, unused, url);
  };

  // 5. window.open wrapper
  var origOpenWin = window.open;
  window.open = function(url, target, features) {
    if (url) {
      url = resolveProxied(url);
    }
    return origOpenWin.call(this, url, target, features);
  };

  // 6. Navigator sendBeacon
  if (navigator.sendBeacon) {
    var origSendBeacon = navigator.sendBeacon;
    navigator.sendBeacon = function(url, data) {
      if (url) url = resolveProxied(url);
      return origSendBeacon.call(this, url, data);
    };
  }

  // 7. Anchor clicks interception
  document.addEventListener('click', function(e) {
    var a = e.target && e.target.closest ? e.target.closest('a') : null;
    if (a && a.href) {
      var raw = a.getAttribute('href');
      if (!raw || raw.startsWith('#') || raw.startsWith('javascript:')) return;
      if (!a.href.includes('/proxy?url=')) {
        e.preventDefault();
        try {
          var resolved = new URL(raw, baseHref).href;
          window.location.href = proxyPrefix + encodeURIComponent(resolved);
        } catch(err) {
          window.location.href = proxyPrefix + encodeURIComponent(a.href);
        }
      }
    }
  }, true);

  // 8. Form submit interception
  document.addEventListener('submit', function(e) {
    var form = e.target;
    if (form && form.action) {
      var rawAction = form.getAttribute('action') || '';
      try {
        var resolved = new URL(rawAction, baseHref).href;
        form.action = proxyPrefix + encodeURIComponent(resolved);
      } catch(err) {}
    }
  }, true);
})();
</script>
`;
}

/**
 * Categorized, user-friendly HTML error page
 */
function renderErrorPage(options: {
  category: 'INVALID_URL' | 'OFFLINE' | 'BLOCKED' | 'SERVER_ERROR' | 'TIMEOUT';
  targetUrl?: string;
  statusCode: number;
  detail?: string;
}): Response {
  let badge = '';
  let title = '';
  let description = '';
  let suggestion = '';

  switch (options.category) {
    case 'INVALID_URL':
      badge = '⚠️ Invalid Web Address';
      title = 'Invalid Web Address';
      description = `The address provided (<code>${escapeHtml(options.targetUrl || 'unknown')}</code>) is malformed or not a valid HTTP/HTTPS URL.`;
      suggestion = 'Please check the URL for typos and ensure it begins with <strong>https://</strong> (e.g. <code>https://wikipedia.org</code>).';
      break;
    case 'OFFLINE':
      badge = '🔍 404 Site Not Found / Offline';
      title = 'Site Not Found or Offline';
      description = `The target server (<code>${escapeHtml(options.targetUrl || '')}</code>) could not be resolved by DNS, or the specific page has been moved or removed.`;
      suggestion = 'Verify the server domain name, or try searching for the site from the Shadow Proxy home page.';
      break;
    case 'BLOCKED':
      badge = '🛡️ Blocked by Website Security';
      title = 'Blocked by Website Security';
      description = `The target site refused the connection (HTTP ${options.statusCode}). Many sites (like YouTube, Cloudflare-protected endpoints, or banking portals) employ anti-bot filters that restrict traffic from datacenter/cloud IP addresses.`;
      suggestion = 'This is an upstream restriction from the target site. For media sites, try navigating to a specific video link directly or try a different website.';
      break;
    case 'TIMEOUT':
      badge = '⏱️ Connection Timed Out';
      title = 'Connection Timed Out';
      description = `The target server (<code>${escapeHtml(options.targetUrl || '')}</code>) took too long to respond or dropped the connection.`;
      suggestion = 'The destination host may be under heavy load or temporarily unavailable. Please try again in a few moments.';
      break;
    case 'SERVER_ERROR':
    default:
      badge = '💥 Target Server Error';
      title = 'Target Site Server Error';
      description = `The remote website returned an internal error (HTTP ${options.statusCode}). Its servers may be experiencing a crash or technical outage.`;
      suggestion = 'This issue originates on the target website itself. Please try reloading or check back later.';
      break;
  }

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)} &bull; Shadow Proxy</title>
  <link rel="icon" href="data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22><text y=%22.9em%22 font-size=%2290%22>⚡</text></svg>">
  <style>
    :root {
      --bg: #070913;
      --card-bg: rgba(14, 18, 36, 0.85);
      --border: rgba(120, 42, 212, 0.25);
      --gradient-primary: linear-gradient(90deg, #3939FF 0%, #782AD4 100%);
      --text-main: #f3f4f6;
      --text-muted: #9ca3af;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body {
      background-color: var(--bg);
      background-image:
        radial-gradient(at 15% 15%, rgba(57, 57, 255, 0.2) 0px, transparent 50%),
        radial-gradient(at 85% 85%, rgba(120, 42, 212, 0.2) 0px, transparent 50%);
      background-attachment: fixed;
      color: var(--text-main);
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.5rem;
    }
    .error-card {
      width: 100%;
      max-width: 560px;
      background: var(--card-bg);
      backdrop-filter: blur(20px);
      -webkit-backdrop-filter: blur(20px);
      border: 1px solid var(--border);
      border-radius: 20px;
      padding: 2.5rem;
      box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.6), 0 0 30px rgba(120, 42, 212, 0.15);
      text-align: left;
    }
    .badge {
      display: inline-block;
      padding: 0.35rem 0.85rem;
      border-radius: 9999px;
      background: rgba(120, 42, 212, 0.15);
      border: 1px solid rgba(120, 42, 212, 0.35);
      color: #c4b5fd;
      font-size: 0.82rem;
      font-weight: 600;
      margin-bottom: 1.25rem;
    }
    h1 {
      font-size: 1.85rem;
      font-weight: 800;
      letter-spacing: -0.025em;
      background: var(--gradient-primary);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
      margin-bottom: 1rem;
    }
    p {
      color: var(--text-muted);
      font-size: 0.95rem;
      line-height: 1.6;
      margin-bottom: 1.25rem;
    }
    code {
      background: rgba(0, 0, 0, 0.4);
      padding: 0.2rem 0.45rem;
      border-radius: 6px;
      color: #ede9fe;
      font-family: monospace;
      font-size: 0.88rem;
      word-break: break-all;
    }
    .suggestion-box {
      background: rgba(57, 57, 255, 0.08);
      border: 1px solid rgba(57, 57, 255, 0.2);
      border-radius: 12px;
      padding: 1rem 1.25rem;
      margin-bottom: 2rem;
      font-size: 0.9rem;
      color: #c7d2fe;
      line-height: 1.5;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
      padding: 0.9rem 1.75rem;
      background: var(--gradient-primary);
      color: white;
      text-decoration: none;
      font-weight: 700;
      border-radius: 12px;
      font-size: 0.95rem;
      transition: all 0.2s ease;
      box-shadow: 0 4px 18px rgba(57, 57, 255, 0.35);
    }
    .btn:hover {
      transform: translateY(-2px);
      box-shadow: 0 6px 25px rgba(120, 42, 212, 0.5);
    }
  </style>
</head>
<body>
  <div class="error-card">
    <div class="badge">${escapeHtml(badge)}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${description}</p>
    <div class="suggestion-box">
      <strong>💡 What you can do:</strong><br>${suggestion}
    </div>
    <a href="/" class="btn">&larr; Back to Shadow Proxy</a>
  </div>
</body>
</html>`;

  return new Response(html, {
    status: options.statusCode,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    },
  });
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

async function handleProxy(request: Request, env: Env): Promise<Response> {
  const requestUrl = new URL(request.url);
  const isHttps = requestUrl.protocol === 'https:';
  const isNav = isTopLevelNavigation(request);

  // 1. Verify Authentication
  const authenticated = await checkAuth(request, env);
  if (!authenticated) {
    if (isNav) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: `/login?redirect=${encodeURIComponent(requestUrl.pathname + requestUrl.search)}`,
          'Set-Cookie': buildExpiredCookieHeader(),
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
    if (isNav) {
      return renderErrorPage({
        category: 'INVALID_URL',
        statusCode: 400,
        targetUrl: '',
      });
    }
    return new Response(JSON.stringify({ error: 'Missing URL parameter' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(targetUrlStr);
  } catch {
    if (isNav) {
      return renderErrorPage({
        category: 'INVALID_URL',
        statusCode: 400,
        targetUrl: targetUrlStr,
      });
    }
    return new Response(JSON.stringify({ error: 'Invalid URL', targetUrl: targetUrlStr }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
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
        const expected = env.AUTH_TOKEN ? env.AUTH_TOKEN.trim() : '';
        const clean = value.replace(/^Bearer\s+/i, '').trim();
        if (expected && clean === expected) {
          // proxy internal token, don't forward
        } else {
          upstreamHeaders.set(key, value);
        }
      } else {
        upstreamHeaders.set(key, value);
      }
    }
  });

  // Keep Content-Type for POST requests (YouTube /youtubei JSON API)
  if (request.headers.has('content-type')) {
    upstreamHeaders.set('Content-Type', request.headers.get('content-type')!);
  }

  // Keep Range headers for video/audio streaming (YouTube googlevideo)
  const rangeHeader = request.headers.get('Range');
  if (rangeHeader) {
    upstreamHeaders.set('Range', rangeHeader);
  }
  const ifRange = request.headers.get('If-Range');
  if (ifRange) {
    upstreamHeaders.set('If-Range', ifRange);
  }

  // Set Host, Origin, and Referer matching target origin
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
      redirect: 'manual', // intercept 3xx redirects so Location is rewritten
    });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    if (isNav) {
      if (errorMsg.includes('ENOTFOUND') || errorMsg.includes('getaddrinfo') || errorMsg.includes('not found')) {
        return renderErrorPage({
          category: 'OFFLINE',
          statusCode: 404,
          targetUrl: targetUrl.href,
        });
      }
      return renderErrorPage({
        category: 'TIMEOUT',
        statusCode: 504,
        targetUrl: targetUrl.href,
        detail: errorMsg,
      });
    }
    return new Response(
      JSON.stringify({
        error: 'Fetch Failed',
        targetUrl: targetUrl.href,
        detail: errorMsg,
      }),
      {
        status: 502,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
      }
    );
  }

  // Handle upstream error status codes for top-level navigations
  if (isNav && upstreamResponse.status >= 400 && upstreamResponse.status < 600) {
    if (upstreamResponse.status === 403 || upstreamResponse.status === 429) {
      return renderErrorPage({
        category: 'BLOCKED',
        statusCode: upstreamResponse.status,
        targetUrl: targetUrl.href,
      });
    }
    if (upstreamResponse.status === 404) {
      return renderErrorPage({
        category: 'OFFLINE',
        statusCode: 404,
        targetUrl: targetUrl.href,
      });
    }
    if (upstreamResponse.status >= 500) {
      return renderErrorPage({
        category: 'SERVER_ERROR',
        statusCode: upstreamResponse.status,
        targetUrl: targetUrl.href,
      });
    }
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

  // Rewrite Location redirect headers (preserving trailing slashes)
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

  // Cache headers
  const contentType = responseHeaders.get('content-type') || '';

  // Sliding 1-hour session renewal
  if (isNav && env.AUTH_TOKEN) {
    const freshToken = await generateSignedSessionToken(env);
    responseHeaders.set('Set-Cookie', buildSessionCookieHeader(freshToken, isHttps));
  }

  const baseHref = getBaseUrlForTarget(targetUrl);
  responseHeaders.set('X-Proxied-Url', targetUrl.href);
  responseHeaders.set('X-Proxied-Base', baseHref);
  responseHeaders.set('X-Proxied-Origin', targetUrl.origin);

  // 6. Streaming HTMLRewriter for text/html responses
  if (contentType.includes('text/html') && upstreamResponse.body) {
    responseHeaders.delete('content-length');

    const clientScript = generateClientScript(targetUrl, baseHref);
    const rewriter = new HTMLRewriter()
      .on('head', new HeadInjector(clientScript))
      .on('a', new AttributeRewriter('href', baseHref, requestUrl.origin))
      .on('link', new AttributeRewriter('href', baseHref, requestUrl.origin))
      .on('area', new AttributeRewriter('href', baseHref, requestUrl.origin))
      .on('script', new AttributeRewriter('src', baseHref, requestUrl.origin))
      .on('img', new AttributeRewriter('src', baseHref, requestUrl.origin))
      .on('img', new AttributeRewriter('srcset', baseHref, requestUrl.origin, true))
      .on('iframe', new AttributeRewriter('src', baseHref, requestUrl.origin))
      .on('form', new AttributeRewriter('action', baseHref, requestUrl.origin))
      .on('video', new AttributeRewriter('src', baseHref, requestUrl.origin))
      .on('video', new AttributeRewriter('poster', baseHref, requestUrl.origin))
      .on('audio', new AttributeRewriter('src', baseHref, requestUrl.origin))
      .on('source', new AttributeRewriter('src', baseHref, requestUrl.origin))
      .on('source', new AttributeRewriter('srcset', baseHref, requestUrl.origin, true))
      .on('track', new AttributeRewriter('src', baseHref, requestUrl.origin))
      .on('embed', new AttributeRewriter('src', baseHref, requestUrl.origin));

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
    const authenticated = await checkAuth(request, env);
    return new Response(
      JSON.stringify({ authenticated, authRequired, deployId: getDeployId(env) }),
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
      const signedToken = await generateSignedSessionToken(env);
      return new Response(
        JSON.stringify({ ok: true, message: 'Authentication successful' }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': buildSessionCookieHeader(signedToken, isHttps),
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
          'Set-Cookie': buildExpiredCookieHeader(),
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

    // 1. Allowed Public Routes (login, auth API, public favicon)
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

    if (url.pathname === '/favicon.ico' || url.pathname === '/sw.js') {
      if (env.ASSETS) return env.ASSETS.fetch(request);
    }

    // 2. /proxy Route
    if (url.pathname === '/proxy' || url.pathname.startsWith('/proxy/')) {
      return handleProxy(request, env);
    }

    // 3. Strict Root & All Other Routes Protection
    const authenticated = await checkAuth(request, env);
    if (!authenticated) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: '/login',
          'Set-Cookie': buildExpiredCookieHeader(),
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        },
      });
    }

    // 4. Authenticated Root Access (index.html) with sliding session renewal
    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (env.ASSETS) {
        const assetRes = await env.ASSETS.fetch(request);
        const newHeaders = new Headers(assetRes.headers);
        newHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        if (env.AUTH_TOKEN) {
          const freshToken = await generateSignedSessionToken(env);
          newHeaders.set('Set-Cookie', buildSessionCookieHeader(freshToken, isHttps));
        }
        return new Response(assetRes.body, {
          status: assetRes.status,
          statusText: assetRes.statusText,
          headers: newHeaders,
        });
      }
    }

    // 5. Fallback to static assets
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Not Found', { status: 404 });
  },
};
