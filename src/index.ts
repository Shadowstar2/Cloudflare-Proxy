/**
 * Shadow Proxy - Cloudflare Edge URL Relay
 *
 * Supports both Cloudflare Workers (*.workers.dev) and Cloudflare Pages (*.pages.dev).
 * - Clean 1-hour login gate (validates against AUTH_TOKEN, no restart invalidation)
 * - Traps ALL clicked links, form submits, and navigations inside /proxy
 * - Full Cookie Clicker (directory-relative URLs) & YouTube Polymer SPA support
 * - Categorized, user-friendly HTML error pages
 * - Zero-memory streaming HTMLRewriter & byte-range streaming (206)
 */

export interface Env {
  AUTH_TOKEN?: string;
  ASSETS?: Fetcher;
}

/**
 * Signs a session expiry timestamp with AUTH_TOKEN so sessions remain valid across deployments.
 */
async function signSessionExpiry(expiryUnixMs: number, authToken: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(authToken),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(String(expiryUnixMs)));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function validateSessionToken(value: string, authToken: string): Promise<boolean> {
  const separator = value.indexOf('.');
  if (separator <= 0 || separator === value.length - 1) return false;
  const expiryText = value.slice(0, separator);
  if (!/^\d+$/.test(expiryText)) return false;
  const expiryUnixMs = Number(expiryText);
  if (!Number.isSafeInteger(expiryUnixMs) || Date.now() >= expiryUnixMs) return false;
  const suppliedSignature = value.slice(separator + 1);
  if (!/^[a-f0-9]{64}$/i.test(suppliedSignature)) return false;
  const expectedSignature = await signSessionExpiry(expiryUnixMs, authToken);
  return suppliedSignature.toLowerCase() === expectedSignature;
}

async function createSessionToken(env: Env): Promise<string> {
  const expiryUnixMs = Date.now() + 3600_000;
  const authToken = env.AUTH_TOKEN ? env.AUTH_TOKEN.trim() : '';
  return `${expiryUnixMs}.${await signSessionExpiry(expiryUnixMs, authToken)}`;
}

async function checkAuth(request: Request, env: Env): Promise<boolean> {
  const authToken = env.AUTH_TOKEN ? env.AUTH_TOKEN.trim() : '';
  if (!authToken) return true;

  const cookies = parseCookies(request.headers.get('Cookie'));
  const url = new URL(request.url);
  const candidates = [
    cookies['cf_proxy_token'],
    request.headers.get('X-Shadow-Token') || undefined,
    url.searchParams.get('t') || undefined,
  ].filter((value): value is string => Boolean(value));
  for (const value of candidates) {
    if (await validateSessionToken(value, authToken)) return true;
  }
  return false;
}

function parseCookies(header: string | null): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const pair of header.split(';')) {
    const idx = pair.indexOf('=');
    if (idx < 0) continue;
    const key = pair.substring(0, idx).trim();
    const rawValue = pair.substring(idx + 1).trim();
    try { cookies[key] = decodeURIComponent(rawValue); } catch { cookies[key] = rawValue; }
  }
  return cookies;
}

async function buildSessionCookieHeader(env: Env, _isHttps: boolean): Promise<string> {
  const token = await createSessionToken(env);
  return `cf_proxy_token=${token}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

function isTopLevelNavigation(request: Request): boolean {
  if (request.method !== 'GET') return false;
  const mode = request.headers.get('Sec-Fetch-Mode');
  if (mode === 'navigate') return true;
  if (mode) return false;
  return (request.headers.get('Accept') || '').includes('text/html');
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
  const candidates: string[] = [];
  let position = 0;

  while (position < srcset.length) {
    while (position < srcset.length && /[\s,]/.test(srcset[position])) position++;
    if (position >= srcset.length) break;

    const start = position;
    const isDataUrl = srcset.slice(position, position + 5).toLowerCase() === 'data:';
    while (
      position < srcset.length &&
      !/\s/.test(srcset[position]) &&
      (isDataUrl || srcset[position] !== ',')
    ) position++;
    const candidateUrl = srcset.slice(start, position);
    let descriptor = '';

    if (srcset[position] === ',') {
      position++;
    } else {
      while (position < srcset.length && /\s/.test(srcset[position])) position++;
      const descriptorStart = position;
      while (position < srcset.length && srcset[position] !== ',') position++;
      descriptor = srcset.slice(descriptorStart, position).trim();
      if (srcset[position] === ',') position++;
    }

    if (candidateUrl) {
      const routed = rewriteUrl(candidateUrl, baseUrl, proxyOrigin);
      candidates.push(descriptor ? `${routed} ${descriptor}` : routed);
    }
  }

  return candidates.join(', ');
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

class SecurityAttributeStripper {
  element(element: Element) {
    element.removeAttribute('integrity');
    element.removeAttribute('nonce');
    element.removeAttribute('crossorigin');
  }
}

class StyleTagRewriter {
  private content = '';
  constructor(private baseUrl: string, private proxyOrigin: string) {}
  text(chunk: Text) {
    this.content += chunk.text;
    if (chunk.lastInTextNode) {
      chunk.replace(rewriteCssReferences(this.content, this.baseUrl, this.proxyOrigin));
      this.content = '';
    } else {
      chunk.replace('');
    }
  }
}

class StyleAttributeRewriter {
  constructor(private baseUrl: string, private proxyOrigin: string) {}
  element(element: Element) {
    const style = element.getAttribute('style');
    if (style) element.setAttribute('style', rewriteCssReferences(style, this.baseUrl, this.proxyOrigin));
  }
}

function rewriteCssReferences(css: string, baseUrl: string, proxyOrigin: string): string {
  return css
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (_m, _quote: string, value: string) =>
      'url("' + rewriteUrl(value, baseUrl, proxyOrigin).replace(/"/g, '%22') + '")')
    .replace(/(@import\s+)(['"])([^'"]+)\2/gi, (_m, prefix: string, quote: string, value: string) =>
      prefix + quote + rewriteUrl(value, baseUrl, proxyOrigin) + quote);
}

class HeadInjector {
  constructor(private clientScript: string) {}

  element(element: Element) {
    element.prepend(this.clientScript, { html: true });
  }
}

function generateClientScript(targetUrl: URL, baseHref: string): string {
  return `<script data-shadow-proxy="runtime">(function(){
var base=${JSON.stringify(baseHref)}, prefix=location.origin+'/proxy?url=', authToken=sessionStorage.getItem('shadowProxyToken')||'';
function route(value,baseUrl){if(value==null)return value;var raw=String(value).trim();if(!raw||/^(data:|blob:|javascript:|mailto:|tel:|#)/i.test(raw)||raw.indexOf(prefix)===0||raw.indexOf('/proxy?url=')===0)return raw;try{return prefix+encodeURIComponent(new URL(raw,baseUrl||base).href)}catch(e){return raw}}
function routeSrcset(value){var out=[],i=0;while(i<value.length){while(i<value.length&&(value.charCodeAt(i)<=32||value[i]===','))i++;if(i>=value.length)break;var start=i,isData=value.slice(i,i+5).toLowerCase()==='data:';while(i<value.length&&value.charCodeAt(i)>32&&(isData||value[i]!==','))i++;var url=value.slice(start,i),descriptor='';if(value[i]===',')i++;else{while(i<value.length&&value.charCodeAt(i)<=32)i++;var d=i;while(i<value.length&&value[i]!==',')i++;descriptor=value.slice(d,i).trim();if(value[i]===',')i++}if(url)out.push(route(url)+(descriptor?' '+descriptor:''))}return out.join(', ')}
function rewriteElement(el){
  if(!el||el.nodeType!==1)return;
  var tag=(el.tagName||'').toLowerCase();
  if(tag==='style'){var css=el.textContent||'',nextCss=css.replace(/url\\(\\s*(['"]?)([^'")]+)\\1\\s*\\)/gi,function(_m,_q,url){return 'url("'+route(url).replace(/"/g,'%22')+'")'}).replace(/(@import\\s+)(['"])([^'"]+)\\2/gi,function(_m,prefix,quote,url){return prefix+quote+route(url)+quote});if(nextCss!==css)el.textContent=nextCss}
  if(tag==='script'||tag==='link'||tag==='img'){el.removeAttribute('integrity');el.removeAttribute('nonce');el.removeAttribute('crossorigin')}
  ['href','src','action','poster','data-src','data','srcset','imagesrcset'].forEach(function(name){
    var value=el.getAttribute(name); if(!value)return;
    var next=(name==='srcset'||name==='imagesrcset')?routeSrcset(value):route(value);
    if(next!==value)el.setAttribute(name,next)
  });
  var style=el.getAttribute('style');if(style){var nextStyle=style.replace(/url\\(\\s*(['"]?)([^'")]+)\\1\\s*\\)/gi,function(_m,_q,url){return 'url("'+route(url).replace(/"/g,'%22')+'")'});if(nextStyle!==style)el.setAttribute('style',nextStyle)}
}
if(navigator.serviceWorker&&navigator.serviceWorker.controller)navigator.serviceWorker.controller.postMessage({type:'SET_TARGET_URL',targetUrl:${JSON.stringify(targetUrl.href)},baseHref:base,targetOrigin:${JSON.stringify(targetUrl.origin)}});
document.addEventListener('click',function(e){var a=e.target&&e.target.closest&&e.target.closest('a');if(!a||e.defaultPrevented||e.button!==0)return;var href=a.getAttribute('href');if(!href||/^(#|javascript:)/i.test(href.trim()))return;var destination=route(href,base);a.setAttribute('href',destination);if(e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;e.preventDefault();e.stopImmediatePropagation();if((a.getAttribute('target')||'').toLowerCase()==='_blank')window.open(destination,'_blank');else window.location.href=destination},true);
document.addEventListener('auxclick',function(e){var a=e.target&&e.target.closest&&e.target.closest('a');if(!a)return;var href=a.getAttribute('href');if(!href||/^(#|javascript:)/i.test(href.trim()))return;var destination=route(href);a.setAttribute('href',destination);if(e.button===1){e.preventDefault();e.stopImmediatePropagation();window.open(destination,'_blank')}},true);
document.addEventListener('submit',function(e){var f=e.target;if(!f||!f.tagName||f.tagName.toLowerCase()!=='form')return;e.preventDefault();e.stopImmediatePropagation();var action=route(f.getAttribute('action')||base);if((f.method||'get').toLowerCase()==='get'){var target=new URL(new URL(action,location.href).searchParams.get('url')||base);new FormData(f).forEach(function(v,k){if(typeof v==='string')target.searchParams.append(k,v)});window.location.href=prefix+encodeURIComponent(target.href)}else{f.action=action;HTMLFormElement.prototype.submit.call(f)}},true);
var observer=new MutationObserver(function(records){records.forEach(function(record){if(record.type==='attributes'){rewriteElement(record.target);return}record.addedNodes.forEach(function(node){if(node.nodeType!==1)return;rewriteElement(node);node.querySelectorAll('a,area,base,link,script,img,iframe,form,video,audio,source,track,embed,object,[style]').forEach(rewriteElement)})})});
observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['href','src','action','poster','data-src','data','srcset','imagesrcset','style','integrity','nonce','crossorigin']});
var open0=window.open;window.open=function(url,name,features){return open0.call(this,url?route(url):url,name,features)};
['pushState','replaceState'].forEach(function(method){var original=history[method];history[method]=function(state,title,url){if(url){var absolute=new URL(url,base).href;base=absolute;url=route(absolute)}return original.call(this,state,title,url)}});
var fetch0=window.fetch;window.fetch=function(input,init){var headers=new Headers(init&&init.headers||(input instanceof Request?input.headers:undefined));if(authToken)headers.set('X-Shadow-Token',authToken);init=Object.assign({},init||{},{headers:headers,credentials:'include'});if(typeof input==='string'||input instanceof URL)input=route(input);else if(input&&input.url)input=new Request(route(input.url),input);return fetch0.call(this,input,init)};
var xhr0=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(method,url){var args=Array.prototype.slice.call(arguments);args[1]=route(url);var result=xhr0.apply(this,args);if(authToken)this.setRequestHeader('X-Shadow-Token',authToken);return result};
})();</script>`;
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
      description = `The target site refused the connection (HTTP ${options.statusCode}). Many sites (like YouTube, Cloudflare-protected endpoints, or banking portals) employ anti-bot filters that restrict traffic from cloud/proxy servers.`;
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
      --gradient-90: linear-gradient(90deg, #3939FF 0%, #782AD4 100%);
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
      background: var(--gradient-90);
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
      background: var(--gradient-90);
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
    if (request.method === 'GET' && isNav) {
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
    'x-shadow-token',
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

  const hostname = targetUrl.hostname.toLowerCase();
  const isYouTubeMediaHost =
    hostname === 'youtube.com' ||
    hostname.endsWith('.youtube.com') ||
    hostname === 'youtu.be' ||
    hostname.endsWith('.youtu.be') ||
    hostname.endsWith('.ytimg.com') ||
    hostname.endsWith('.googlevideo.com');
  upstreamHeaders.set('Origin', isYouTubeMediaHost ? 'https://www.youtube.com' : targetUrl.origin);
  upstreamHeaders.set('Referer', isYouTubeMediaHost ? 'https://www.youtube.com/' : targetUrl.href);
  upstreamHeaders.set(
    'User-Agent',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36'
  );
  if (isYouTubeMediaHost) upstreamHeaders.set('Accept-Language', 'en-US,en;q=0.9');

  const hasBody = !['GET', 'HEAD'].includes(request.method);

  let upstreamResponse: Response;
  try {
    const upstreamInit: RequestInit & { duplex?: 'half' } = {
      method: request.method,
      headers: upstreamHeaders,
      body: hasBody ? request.body : undefined,
      redirect: 'manual',
    };
    if (hasBody) upstreamInit.duplex = 'half';
    upstreamResponse = await fetch(targetUrl.href, upstreamInit);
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
    'strict-transport-security',
  ];
  for (const header of headersToStrip) {
    responseHeaders.delete(header);
  }

  const finalTargetUrl = upstreamResponse.url ? new URL(upstreamResponse.url) : targetUrl;

  // Rewrite every upstream redirect target back through the proxy.
  const location = responseHeaders.get('location');
  if (location) {
    try {
      const resolvedRedirect = new URL(location, finalTargetUrl.href).href;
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
    const cookieHeader = await buildSessionCookieHeader(env, isHttps);
    responseHeaders.append('Set-Cookie', cookieHeader);
  }

  const baseHref = finalTargetUrl.href;
  responseHeaders.set('X-Proxied-Url', finalTargetUrl.href);
  responseHeaders.set('X-Proxied-Base', baseHref);
  responseHeaders.set('X-Proxied-Origin', finalTargetUrl.origin);

  // 6. Streaming HTMLRewriter for text/html responses
  if (contentType.includes('text/html') && upstreamResponse.body) {
    responseHeaders.delete('content-length');

    const clientScript = generateClientScript(finalTargetUrl, baseHref);
    const rewriter = new HTMLRewriter()
      .on('head', new HeadInjector(clientScript))
      .on('[href]', new AttributeRewriter('href', baseHref, requestUrl.origin))
      .on('[src]', new AttributeRewriter('src', baseHref, requestUrl.origin))
      .on('[action]', new AttributeRewriter('action', baseHref, requestUrl.origin))
      .on('[poster]', new AttributeRewriter('poster', baseHref, requestUrl.origin))
      .on('[data-src]', new AttributeRewriter('data-src', baseHref, requestUrl.origin))
      .on('[data]', new AttributeRewriter('data', baseHref, requestUrl.origin))
      .on('[srcset]', new AttributeRewriter('srcset', baseHref, requestUrl.origin, true))
      .on('[imagesrcset]', new AttributeRewriter('imagesrcset', baseHref, requestUrl.origin, true))
      .on('[style]', new StyleAttributeRewriter(baseHref, requestUrl.origin))
      .on('style', new StyleTagRewriter(baseHref, requestUrl.origin))
      .on('script', new SecurityAttributeStripper())
      .on('link', new SecurityAttributeStripper())
      .on('img', new SecurityAttributeStripper());

    return rewriter.transform(
      new Response(upstreamResponse.body, {
        status: upstreamResponse.status,
        statusText: upstreamResponse.statusText,
        headers: responseHeaders,
      })
    );
  }

  if (contentType.toLowerCase().includes('text/css') && upstreamResponse.body) {
    const css = await upstreamResponse.text();
    const rewritten = rewriteCssReferences(css, baseHref, requestUrl.origin);
    responseHeaders.delete('content-length');
    return new Response(rewritten, { status: upstreamResponse.status, statusText: upstreamResponse.statusText, headers: responseHeaders });
  }

  // Stream directly for non-HTML (JSON APIs, media ranges, images, scripts)
  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: responseHeaders,
  });
}

const LOCAL_PATHS = new Set(['/','/index.html','/login','/login.html','/browse','/browse.html','/api/auth','/sw.js','/proxy']);
function isLocalPath(path: string): boolean { return LOCAL_PATHS.has(path); }
function getRefererTarget(request: Request): URL | null {
  try { const value=new URL(request.headers.get('Referer')||'').searchParams.get('url'); return value ? new URL(value) : null; } catch { return null; }
}
async function handleAuth(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const isHttps = url.protocol === 'https:';

  // GET /api/auth/status
  if (url.pathname === '/api/auth/status') {
    const authRequired = Boolean(env.AUTH_TOKEN && env.AUTH_TOKEN.trim().length > 0);
    const authenticated = await checkAuth(request, env);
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
      const sessionToken = await createSessionToken(env);
      const cookieHeader = `cf_proxy_token=${sessionToken}; Path=/; HttpOnly; Secure; SameSite=Lax`;
      return new Response(
        JSON.stringify({ ok: true, message: 'Authentication successful', token: sessionToken }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': cookieHeader,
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

  // Logout does not clear the session cookie; it expires naturally or is overwritten on sign-in.
  if (url.pathname === '/api/auth/logout') {
    return new Response(JSON.stringify({ ok: true, message: 'Session will expire automatically' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }

  return new Response('Not Found', { status: 404 });
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const isHttps = url.protocol === 'https:';

    // 1. Allowed Public Routes (login, auth API, public favicon)
    if (url.pathname === '/login' || url.pathname === '/login.html') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
      }
      if (env.ASSETS) {
        const loginAssetUrl = new URL('/login.html', request.url);
        const loginReq = new Request(loginAssetUrl, {
          method: request.method,
          headers: request.headers,
          redirect: 'manual',
        });
        const loginResponse = await env.ASSETS.fetch(loginReq);
        const loginHeaders = new Headers(loginResponse.headers);
        loginHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        // Never leak a Static Assets clean-URL redirect to the browser.
        loginHeaders.delete('Location');
        return new Response(loginResponse.body, {
          status: 200,
          headers: loginHeaders,
        });
      }
      return new Response('Login page not found', { status: 404 });
    }

    if (url.pathname.startsWith('/api/auth')) {
      return handleAuth(request, env);
    }

    if (url.pathname === '/favicon.ico' || url.pathname === '/sw.js') {
      if (env.ASSETS) return env.ASSETS.fetch(request);
    }

    if (!isLocalPath(url.pathname) && !url.pathname.startsWith('/api/auth/')) {
      const refTarget = getRefererTarget(request);
      if (refTarget) {
        try {
          const resolved = new URL(url.pathname + url.search, refTarget);
          return handleProxy(new Request(new URL('/proxy?url=' + encodeURIComponent(resolved.href), url.origin), request), env);
        } catch { /* Continue local route handling. */ }
      }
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
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        },
      });
    }

    // 4. Authenticated Root Access (index.html) with sliding session renewal
    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (env.ASSETS) {
        const dashboardUrl = new URL('/index.html', request.url);
        const dashboardRequest = new Request(dashboardUrl, request);
        const assetRes = await env.ASSETS.fetch(dashboardRequest);
        const newHeaders = new Headers(assetRes.headers);
        newHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        if (env.AUTH_TOKEN) {
          const cookieHeader = await buildSessionCookieHeader(env, isHttps);
          newHeaders.set('Set-Cookie', cookieHeader);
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
