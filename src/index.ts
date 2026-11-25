/**
 * Cloudflare Workers Edge URL Proxy
 *
 * Designed for ~5 concurrent users within Cloudflare free tier limits:
 * - 0 memory buffering: Streams response bodies directly via response.body
 * - Minimal CPU usage (<10ms) per request
 * - Strips CSP/frame restrictive headers and rewrites redirects
 * - Preserves caching for static assets (images, CSS, JS, fonts)
 * - Shared-secret authentication (AUTH_TOKEN) via cookie or header
 */

export interface Env {
  AUTH_TOKEN?: string;
  ASSETS?: Fetcher;
}

// File extensions and content-types considered static assets for caching
const STATIC_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|svg|ico|css|js|mjs|woff|woff2|ttf|otf|eot|mp4|webm|mp3|ogg|wav|pdf)$/i;
const STATIC_MIME_TYPES = /^(?:image\/|font\/|video\/|audio\/|text\/css|application\/javascript|text\/javascript)/i;

/**
 * Checks if the request is for a static asset
 */
function isStaticAsset(pathname: string, contentType: string | null): boolean {
  if (STATIC_EXTENSIONS.test(pathname)) {
    return true;
  }
  if (contentType && STATIC_MIME_TYPES.test(contentType)) {
    return true;
  }
  return false;
}

/**
 * Parses cookies from Cookie header
 */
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

/**
 * Authenticates request against env.AUTH_TOKEN.
 * Accepts token via:
 * 1. Authorization: Bearer <token>
 * 2. X-Auth-Token: <token>
 * 3. Cookie: cf_proxy_token=<token> or auth_token=<token>
 * 4. URL query: ?token=<token>
 */
function isAuthenticated(request: Request, env: Env): boolean {
  const expectedToken = env.AUTH_TOKEN ? env.AUTH_TOKEN.trim() : '';
  if (!expectedToken) {
    // If no AUTH_TOKEN configured, access is unrestricted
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

  // 4. Query param (fallback for initial direct browser links)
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

/**
 * Extracts and normalizes target URL from /proxy?url=... or /proxy/<url>
 */
function extractTargetUrl(requestUrl: URL): string | null {
  // Option A: /proxy?url=https://example.com
  const queryUrl = requestUrl.searchParams.get('url');
  if (queryUrl) {
    let trimmed = queryUrl.trim();
    if (!/^https?:\/\//i.test(trimmed)) {
      trimmed = 'https://' + trimmed;
    }
    return trimmed;
  }

  // Option B: /proxy/https://example.com or /proxy/https%3A%2F%2F...
  if (requestUrl.pathname.startsWith('/proxy/')) {
    let rawPath = requestUrl.pathname.slice('/proxy/'.length);
    if (requestUrl.search) {
      rawPath += requestUrl.search;
    }
    try {
      rawPath = decodeURIComponent(rawPath);
    } catch {
      // ignore decode error and use rawPath
    }
    let trimmed = rawPath.trim();
    if (!/^https?:\/\//i.test(trimmed)) {
      trimmed = 'https://' + trimmed;
    }
    return trimmed;
  }

  return null;
}

/**
 * Handles /proxy endpoint with pass-through streaming
 */
async function handleProxy(request: Request, env: Env): Promise<Response> {
  const requestUrl = new URL(request.url);

  // Authentication check
  if (!isAuthenticated(request, env)) {
    const acceptHeader = request.headers.get('Accept') || '';
    if (acceptHeader.includes('text/html')) {
      // Redirect browser navigation to unlock page
      return new Response(null, {
        status: 302,
        headers: {
          Location: '/?auth_required=1',
        },
      });
    }
    return new Response(
      JSON.stringify({
        error: 'Unauthorized',
        message: 'Valid AUTH_TOKEN is required via header, cookie, or query parameter.',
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

  // Handle CORS preflight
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

  // Extract target URL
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

  // Build clean upstream headers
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
    'authorization',
    'x-auth-token',
  ]);

  request.headers.forEach((value, key) => {
    const lowerKey = key.toLowerCase();
    if (!disallowedClientHeaders.has(lowerKey)) {
      if (lowerKey === 'cookie') {
        // Strip out proxy-specific auth cookies before forwarding upstream
        const cookies = parseCookies(value);
        delete cookies['cf_proxy_token'];
        delete cookies['auth_token'];
        const filteredCookie = Object.entries(cookies)
          .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
          .join('; ');
        if (filteredCookie) {
          upstreamHeaders.set('Cookie', filteredCookie);
        }
      } else {
        upstreamHeaders.set(key, value);
      }
    }
  });

  upstreamHeaders.set('Host', targetUrl.host);
  upstreamHeaders.set('Referer', targetUrl.href);
  upstreamHeaders.set('Origin', targetUrl.origin);
  if (!upstreamHeaders.has('User-Agent')) {
    upstreamHeaders.set(
      'User-Agent',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
    );
  }

  // Pass-through body for methods with payload
  const hasBody = !['GET', 'HEAD'].includes(request.method);

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetch(targetUrl.href, {
      method: request.method,
      headers: upstreamHeaders,
      body: hasBody ? request.body : undefined,
      redirect: 'manual', // Intercept 3xx redirects so we can rewrite Location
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

  // Build client response headers
  const responseHeaders = new Headers(upstreamResponse.headers);

  // 1. Strip restrictive security headers that prevent framing/script execution
  const headersToStrip = [
    'content-security-policy',
    'content-security-policy-report-only',
    'x-frame-options',
    'cross-origin-embedder-policy',
    'cross-origin-resource-policy',
    'cross-origin-opener-policy',
  ];
  for (const header of headersToStrip) {
    responseHeaders.delete(header);
  }

  // 2. Rewrite Location header to keep redirects inside /proxy
  const location = responseHeaders.get('location');
  if (location) {
    try {
      const resolvedRedirect = new URL(location, targetUrl.href).href;
      responseHeaders.set(
        'Location',
        `${requestUrl.origin}/proxy?url=${encodeURIComponent(resolvedRedirect)}`
      );
    } catch {
      // Leave unresolvable location as is
    }
  }

  // 3. Add CORS headers so client-side Service Worker and fetch can read response
  responseHeaders.set('Access-Control-Allow-Origin', '*');
  responseHeaders.set('Access-Control-Allow-Credentials', 'true');
  responseHeaders.set('Access-Control-Expose-Headers', '*');

  // 4. Preserve and optimize caching headers for static assets
  const contentType = responseHeaders.get('content-type');
  if (isStaticAsset(targetUrl.pathname, contentType)) {
    // Preserve ETag and Last-Modified automatically from upstreamResponse.headers
    if (!responseHeaders.has('cache-control')) {
      // Set sensible cache defaults to save Cloudflare Worker requests on free tier
      responseHeaders.set(
        'Cache-Control',
        'public, max-age=86400, stale-while-revalidate=604800'
      );
    }
  }

  // Expose current target URL in header so Service Worker can read it
  responseHeaders.set('X-Proxied-Url', targetUrl.href);
  responseHeaders.set('X-Proxied-Origin', targetUrl.origin);

  // 5. Zero-memory stream return directly via response.body
  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: responseHeaders,
  });
}

/**
 * Handles authentication endpoints
 */
async function handleAuth(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const isHttps = url.protocol === 'https:';
  const cookieOptions = `Path=/; SameSite=Lax; Max-Age=2592000; HttpOnly${isHttps ? '; Secure' : ''}`;

  // GET /api/auth/status
  if (url.pathname === '/api/auth/status') {
    const authRequired = Boolean(env.AUTH_TOKEN && env.AUTH_TOKEN.trim().length > 0);
    const authenticated = isAuthenticated(request, env);
    return new Response(
      JSON.stringify({ authenticated, authRequired }),
      {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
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
            'Set-Cookie': `cf_proxy_token=${encodeURIComponent(token.trim())}; ${cookieOptions}`,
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

    // 1. Route /proxy requests
    if (url.pathname === '/proxy' || url.pathname.startsWith('/proxy/')) {
      return handleProxy(request, env);
    }

    // 2. Route /api/auth requests
    if (url.pathname.startsWith('/api/auth')) {
      return handleAuth(request, env);
    }

    // 3. Fallback to Static Assets (index.html, sw.js, css, etc.)
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Not Found', { status: 404 });
  },
};
