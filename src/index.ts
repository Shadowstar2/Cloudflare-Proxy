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

function preserveProxyCookies(headers: Headers, targetHost: string): void {
  const cookieHeaders = headers as Headers & { getSetCookie?: () => string[] };
  const values = typeof cookieHeaders.getSetCookie === 'function'
    ? cookieHeaders.getSetCookie()
    : (headers.get('set-cookie') || '').split(/,\s*(?=[^;,=\s]+=)/).filter(Boolean);
  if (!values.length) return;

  headers.delete('set-cookie');
  for (const value of values) {
    const pair = value.split(';', 1)[0];
    const separator = pair.indexOf('=');
    if (separator <= 0) continue;
    const name = pair.slice(0, separator).trim();
    const cookieValue = pair.slice(separator + 1).trim();
    const attributes = value.split(';').slice(1).map((attribute) => attribute.trim()).filter((attribute) =>
      attribute && !/^domain\s*=/i.test(attribute) && !/^path\s*=/i.test(attribute) &&
      !/^secure$/i.test(attribute) && !/^samesite\s*=/i.test(attribute)
    );
    const prefix = `__sp_${targetHost}_`;
    headers.append('Set-Cookie', `${prefix}${name}=${cookieValue}; ${[...attributes, 'Path=/', 'SameSite=Lax'].join('; ')}`);
  }
}

function upstreamCookieHeader(header: string, targetHost: string): string {
  const cookies = parseCookies(header);
  const labels = targetHost.toLowerCase().split('.');
  const parentHost = labels.length > 2 ? labels.slice(-2).join('.') : '';
  const prefixes = [`__sp_${targetHost.toLowerCase()}_`, ...(parentHost ? [`__sp_${parentHost}_`] : [])];
  const forwarded: string[] = [];
  for (const [name, value] of Object.entries(cookies)) {
    if (name === 'cf_proxy_token' || name === 'auth_token') continue;
    const prefix = prefixes.find((candidate) => name.startsWith(candidate));
    if (prefix) forwarded.push(`${name.slice(prefix.length)}=${encodeURIComponent(value)}`);
  }
  return forwarded.join('; ');
}

function isTopLevelNavigation(request: Request): boolean {
  if (request.method !== 'GET') return false;
  const mode = request.headers.get('Sec-Fetch-Mode');
  if (mode === 'navigate') return true;
  if (mode) return false;
  return (request.headers.get('Accept') || '').includes('text/html');
}

async function buildSessionCookieHeader(env: Env, _isHttps: boolean): Promise<string> {
  const token = await createSessionToken(env);
  return `cf_proxy_token=${token}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

function unwrapTargetUrl(rawPath: string | URL, proxyOrigin = ''): string {
  let value = String(rawPath).trim();
  for (let pass = 0; pass < 16; pass++) {
    const before = value;
    value = value.replace(/^(https?):\/(?!\/)/i, '$1://');
    value = value.replace(/^(https?):\/{3,}/i, '$1://');

    if (proxyOrigin && value.startsWith(`${proxyOrigin}/proxy/`)) {
      value = value.slice(`${proxyOrigin}/proxy/`.length);
    } else if (value.startsWith('/proxy/')) {
      value = value.slice('/proxy/'.length);
    } else if (value.startsWith('/proxy?url=')) {
      const wrapped = new URL(value, proxyOrigin || 'https://proxy.invalid');
      value = wrapped.searchParams.get('url') || value;
    } else if (proxyOrigin && value.startsWith(`${proxyOrigin}/proxy?`)) {
      const wrapped = new URL(value);
      value = wrapped.searchParams.get('url') || value;
    }

    if (!/^https?:\/\//i.test(value) && /%3a|%2f/i.test(value)) {
      try { value = decodeURIComponent(value); } catch { /* Keep malformed escapes unchanged. */ }
    }

    const nestedProxy = value.lastIndexOf('/proxy/http');
    if (nestedProxy >= 0) {
      value = value.slice(nestedProxy + '/proxy/'.length);
    } else {
      const embeddedHttps = value.lastIndexOf('https://');
      const embeddedHttp = value.lastIndexOf('http://');
      const embedded = Math.max(embeddedHttps, embeddedHttp);
      const lastProxy = value.lastIndexOf('/proxy/');
      if (embedded > lastProxy && lastProxy >= 0) value = value.slice(embedded);
    }

    value = value.replace(/^(https?):\/(?!\/)/i, '$1://');
    if (value === before) break;
  }
  return value;
}

function toProxyUrl(targetUrl: string | URL, baseUrl: string | URL, proxyOrigin: string): string {
  const raw = String(targetUrl).trim();
  if (!raw || /^(data:|blob:|javascript:|mailto:|tel:|#)/i.test(raw)) return raw;
  try {
    const unwrapped = unwrapTargetUrl(raw, proxyOrigin);
    const currentTargetUrl = new URL(baseUrl);
    const resolved = new URL(unwrapped, currentTargetUrl);
    const proxyHost = new URL(proxyOrigin).hostname;
    if (resolved.hostname === proxyHost && !isProxyOwnedPath(resolved.pathname)) {
      resolved.protocol = currentTargetUrl.protocol;
      resolved.host = currentTargetUrl.host;
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return raw;
    return `/proxy/${resolved.href}`;
  } catch {
    return raw;
  }
}

function toDirectMediaUrl(targetUrl: string, baseUrl: string, proxyOrigin: string): string {
  const raw = targetUrl.trim();
  if (!raw || /^(data:|blob:|javascript:|mailto:|tel:|#)/i.test(raw)) return raw;
  try {
    const resolved = new URL(unwrapTargetUrl(raw, proxyOrigin), baseUrl);
    if (/\.(?:pdf|doc|docx|xls|xlsx|ppt|pptx|epub|txt|csv|zip|rar|7z|tar|gz|json|xml|wasm)$/i.test(resolved.pathname)) {
      return toProxyUrl(resolved.href, baseUrl, proxyOrigin);
    }
    return resolved.protocol === 'http:' || resolved.protocol === 'https:' ? resolved.href : raw;
  } catch {
    return raw;
  }
}

function isProxyOwnedPath(pathname: string): boolean {
  return pathname === '/' || pathname.startsWith('/proxy/') || pathname === '/proxy' ||
    pathname.startsWith('/login') || pathname.startsWith('/api/auth') || pathname === '/sw.js';
}

function extractTargetUrl(requestUrl: URL): string | null {
  const queryTarget = requestUrl.searchParams.get('url');
  if (queryTarget) return normalizeTargetUrl(unwrapTargetUrl(queryTarget, requestUrl.origin));

  if (requestUrl.pathname.startsWith('/proxy/')) {
    const pathTarget = requestUrl.pathname.slice('/proxy/'.length) + requestUrl.search;
    return normalizeTargetUrl(unwrapTargetUrl(pathTarget, requestUrl.origin));
  }
  return null;
}

function normalizeTargetUrl(value: string): string | null {
  const normalized = unwrapTargetUrl(value);
  const trimmed = normalized.trim();
  if (!trimmed) return null;
  try {
    const target = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
    return target.href;
  } catch {
    return null;
  }
}

function rewriteSrcset(value: string, baseUrl: string, proxyOrigin: string, directMedia = false): string {
  const candidates: string[] = [];
  let index = 0;
  while (index < value.length) {
    while (index < value.length && (value.charCodeAt(index) <= 32 || value[index] === ',')) index++;
    if (index >= value.length) break;
    const start = index;
    const dataUrl = value.slice(index, index + 5).toLowerCase() === 'data:';
    while (index < value.length && value.charCodeAt(index) > 32 && (dataUrl || value[index] !== ',')) index++;
    const url = value.slice(start, index);
    let descriptor = '';
    if (value[index] === ',') {
      index++;
    } else {
      while (index < value.length && value.charCodeAt(index) <= 32) index++;
      const descriptorStart = index;
      while (index < value.length && value[index] !== ',') index++;
      descriptor = value.slice(descriptorStart, index).trim();
      if (value[index] === ',') index++;
    }
    if (url) {
      const resolved = directMedia
        ? toDirectMediaUrl(url, baseUrl, proxyOrigin)
        : toProxyUrl(url, baseUrl, proxyOrigin);
      candidates.push(resolved + (descriptor ? ` ${descriptor}` : ''));
    }
  }
  return candidates.join(', ');
}

class AttributeRewriter {
  constructor(
    private readonly attributeName: string,
    private readonly baseUrl: string,
    private readonly proxyOrigin: string,
    private readonly srcset = false,
    private readonly directMedia = false
  ) {}
  element(element: Element) {
    if (isUntouchedLayoutElement(element)) return;
    if (!this.directMedia && isPassiveMediaAttribute(element.tagName.toLowerCase(), this.attributeName)) return;
    const value = element.getAttribute(this.attributeName);
    if (!value) return;
    element.setAttribute(
      this.attributeName,
      this.srcset
        ? rewriteSrcset(value, this.baseUrl, this.proxyOrigin, this.directMedia)
        : this.directMedia
          ? toDirectMediaUrl(value, this.baseUrl, this.proxyOrigin)
          : toProxyUrl(value, this.baseUrl, this.proxyOrigin)
    );
  }
}

function isPassiveMediaAttribute(tagName: string, attributeName: string): boolean {
  if (attributeName === 'src') return ['img', 'video', 'audio', 'source'].includes(tagName);
  if (attributeName === 'poster') return tagName === 'video';
  if (attributeName === 'srcset') return tagName === 'img' || tagName === 'source';
  return false;
}

class RemoveAttributeRewriter {
  constructor(private readonly attributeName: string) {}
  element(element: Element) {
    if (!isUntouchedLayoutElement(element)) element.removeAttribute(this.attributeName);
  }
}

function isUntouchedLayoutElement(element: Element): boolean {
  return ['svg', 'use', 'path', 'symbol', 'header'].includes(element.tagName.toLowerCase());
}

function rewriteCssReferences(css: string, baseUrl: string, proxyOrigin: string): string {
  return css
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (_match, _quote: string, value: string) =>
      `url("${toProxyUrl(value, baseUrl, proxyOrigin).replace(/"/g, '%22')}")`)
    .replace(/(@import\s+)(['"])([^'"]+)\2/gi, (_match, prefix: string, quote: string, value: string) =>
      prefix + quote + toProxyUrl(value, baseUrl, proxyOrigin) + quote);
}

class InlineStyleRewriter {
  constructor(private readonly baseUrl: string, private readonly proxyOrigin: string) {}
  element(element: Element) {
    // Preserve sizing and layout styles on embedded media and SVG containers.
    if (isUntouchedLayoutElement(element) || ['picture', 'source', 'iframe'].includes(element.tagName.toLowerCase())) return;
    const value = element.getAttribute('style');
    if (value) element.setAttribute('style', rewriteCssReferences(value, this.baseUrl, this.proxyOrigin));
  }
}

class StyleElementRewriter {
  private content = '';
  constructor(private readonly baseUrl: string, private readonly proxyOrigin: string) {}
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

class HeadInjector {
  constructor(private readonly script: string) {}
  element(element: Element) { element.prepend(this.script, { html: true }); }
}

function generateClientScript(targetUrl: URL, proxyOrigin: string): string {
  return `<script data-shadow-proxy="runtime">(function(){
var origin=${JSON.stringify(proxyOrigin)},proxyHostname=new URL(origin).hostname,prefix='/proxy/';
function unwrapTargetUrl(raw){var value=String(raw||'').trim();for(var pass=0;pass<16;pass++){var before=value;value=value.replace(/^(https?):\\/(?!\\/)/i,'$1://').replace(/^(https?):\\/{3,}/i,'$1://');if(value.indexOf(origin+'/proxy/')===0)value=value.slice((origin+'/proxy/').length);else if(value.indexOf('/proxy/')===0)value=value.slice(7);else if(value.indexOf('/proxy?url=')===0||value.indexOf(origin+'/proxy?')===0){try{value=new URL(value,origin).searchParams.get('url')||value}catch(e){}}if(!/^https?:\\/\\//i.test(value)&&/%3a|%2f/i.test(value)){try{value=decodeURIComponent(value)}catch(e){}}var nested=value.lastIndexOf('/proxy/http');if(nested>=0)value=value.slice(nested+7);else{var lastProxy=value.lastIndexOf('/proxy/'),lastHttp=Math.max(value.lastIndexOf('https://'),value.lastIndexOf('http://'));if(lastProxy>=0&&lastHttp>lastProxy)value=value.slice(lastHttp)}value=value.replace(/^(https?):\\/(?!\\/)/i,'$1://');if(value===before)break}return value}
var initial=location.pathname.replace(/^\\/proxy\\//,'')+location.search,currentTargetUrl;try{currentTargetUrl=new URL(unwrapTargetUrl(initial),${JSON.stringify(targetUrl.href)})}catch(e){currentTargetUrl=new URL(${JSON.stringify(targetUrl.href)})}window.__SHADOW_TARGET__=currentTargetUrl.href;
function getTarget(){try{currentTargetUrl=new URL(window.__SHADOW_TARGET__)}catch(e){}return currentTargetUrl}
function toProxyUrl(value,baseUrl){if(value==null)return value;var raw=String(value).trim();if(!raw||/^(data:|blob:|javascript:|mailto:|tel:|#)/i.test(raw))return raw;try{var active=baseUrl?new URL(baseUrl):getTarget(),resolved=new URL(unwrapTargetUrl(raw),active);if(resolved.hostname===proxyHostname&&!(/^\\/proxy(?:\\/|$)/.test(resolved.pathname)||/^\\/login/.test(resolved.pathname)||/^\\/api\\/auth/.test(resolved.pathname)||resolved.pathname==='/sw.js'||resolved.pathname==='/')){resolved.protocol=active.protocol;resolved.host=active.host}if(resolved.protocol!=='http:'&&resolved.protocol!=='https:')return raw;return prefix+resolved.href}catch(e){return raw}}
function targetFromProxy(value){try{var url=new URL(value,origin);return new URL(unwrapTargetUrl(url.pathname+url.search,origin))}catch(e){return null}}
function updateTarget(target){currentTargetUrl=new URL(target.href||target);window.__SHADOW_TARGET__=currentTargetUrl.href;if(navigator.serviceWorker&&navigator.serviceWorker.controller)navigator.serviceWorker.controller.postMessage({type:'SET_TARGET_URL',targetUrl:currentTargetUrl.href,baseHref:currentTargetUrl.href})}
updateTarget(currentTargetUrl);
window.addEventListener('error',function(event){var el=event.target;if(!el||!el.tagName||el.dataset&&el.dataset.spFallback)return;var tag=el.tagName.toLowerCase();if(['img','video','audio','source'].indexOf(tag)<0)return;var original=el.currentSrc||el.getAttribute('src')||el.src;if(!original||/^(data:|blob:|javascript:|mailto:|tel:|#)/i.test(original))return;try{var resolved=new URL(unwrapTargetUrl(original),getTarget());if(resolved.protocol!=='http:'&&resolved.protocol!=='https:')return;el.dataset.spFallback='1';el.removeAttribute('srcset');el.setAttribute('src',prefix+resolved.href);var parent=el.parentElement;if(tag==='source'&&parent&&/^(VIDEO|AUDIO)$/.test(parent.tagName))parent.load();else if(tag==='video'||tag==='audio')el.load()}catch(e){}},true);
document.addEventListener('click',function(e){var a=e.target&&e.target.closest&&e.target.closest('a');if(!a||e.defaultPrevented)return;var href=a.getAttribute('href');if(!href||/^(#|javascript:)/i.test(href.trim()))return;var destination=toProxyUrl(href,getTarget());a.setAttribute('href',destination);if(e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;e.preventDefault();e.stopImmediatePropagation();if((a.getAttribute('target')||'').toLowerCase()==='_blank')window.open(destination,'_blank');else window.location.href=destination},true);
document.addEventListener('submit',function(e){var form=e.target;if(!form||!form.tagName||form.tagName.toLowerCase()!=='form')return;e.preventDefault();e.stopImmediatePropagation();var active=getTarget(),action=toProxyUrl(form.getAttribute('action')||active.href,active);if((form.method||'get').toLowerCase()==='get'){var target=targetFromProxy(action)||new URL(action,active.href);new FormData(form).forEach(function(value,key){if(typeof value==='string')target.searchParams.append(key,value)});window.location.href=toProxyUrl(target.href,active)}else{form.action=action;HTMLFormElement.prototype.submit.call(form)}},true);
var open0=window.open;window.open=function(url,name,features){return open0.call(this,url?toProxyUrl(url,getTarget()):url,name,features)};
['pushState','replaceState'].forEach(function(method){var original=history[method];history[method]=function(state,title,url){if(url){try{var resolved=new URL(unwrapTargetUrl(url),getTarget());updateTarget(resolved);url='/proxy/'+resolved.href}catch(e){}}return original.call(this,state,title,url)}});
var fetch0=window.fetch;window.fetch=function(input,init){var active=getTarget(),options=Object.assign({},init||{});options.credentials='include';if(input instanceof Request){var requestTarget=toProxyUrl(input.url,active),cloned=new Request(requestTarget,input);input=options&&Object.keys(options).length>1?new Request(cloned,options):cloned}else if(typeof input==='string'||input instanceof URL){input=toProxyUrl(input,active)}else if(input&&input.url){input=new Request(toProxyUrl(input.url,active),input)}return fetch0.call(this,input,options)};
var xhr0=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(method,url){var args=Array.prototype.slice.call(arguments);args[1]=toProxyUrl(url,getTarget());return xhr0.apply(this,args)};
var beacon0=navigator.sendBeacon;if(beacon0)navigator.sendBeacon=function(url,data){return beacon0.call(this,toProxyUrl(url,getTarget()),data)};
})();</script>`;
}

function renderErrorPage(options: {
  category: 'INVALID_URL' | 'BAD_REQUEST' | 'CONNECTION_ERROR' | 'OFFLINE' | 'BLOCKED' | 'SERVER_ERROR' | 'TIMEOUT';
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
      badge = '400 Bad Request';
      title = 'Bad Request';
      description = `The address <code>${escapeHtml(options.targetUrl || 'provided')}</code> is malformed or is not a valid HTTP/HTTPS URL.`;
      suggestion = 'Check the address and try again.';
      break;
    case 'BAD_REQUEST':
      badge = `${options.statusCode} Bad Request`;
      title = 'Bad Request';
      description = `The target site rejected the request (HTTP ${options.statusCode}).`;
      suggestion = 'Check the address and try again.';
      break;
    case 'CONNECTION_ERROR':
      badge = '502 Bad Gateway';
      title = 'Could Not Reach Site';
      description = `The proxy could not connect to <code>${escapeHtml(options.targetUrl || '')}</code>.`;
      suggestion = 'Check the address or try again later.';
      break;
    case 'OFFLINE':
      badge = '404 Site Not Found';
      title = 'Site Not Found';
      description = `The page at <code>${escapeHtml(options.targetUrl || '')}</code> could not be found.`;
      suggestion = 'Check the address or try again later.';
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
      description = `The target site at <code>${escapeHtml(options.targetUrl || '')}</code> took too long to respond.`;
      suggestion = 'Try again in a few moments.';
      break;
    case 'SERVER_ERROR':
    default:
      badge = '💥 Target Server Error';
      title = 'Target Site Server Error';
      description = `The target site returned an error (HTTP ${options.statusCode}).`;
      suggestion = 'Try again later.';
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
  const isNav = isTopLevelNavigation(request);
  const authenticated = await checkAuth(request, env);
  if (!authenticated) {
    if (isNav) {
      return new Response(null, { status: 302, headers: {
        Location: `/login?redirect=${encodeURIComponent(requestUrl.pathname + requestUrl.search)}`,
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      }});
    }
    return new Response(JSON.stringify({ error: 'Unauthorized', message: 'Valid session required. Please authenticate at /login.' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }

  // Keep the existing query-style landing-page link working, then use path-based URLs for all proxy pages.
  if (requestUrl.pathname === '/proxy' && requestUrl.searchParams.has('url') && !request.headers.has('X-Shadow-Target-Url')) {
    const queryTarget = normalizeTargetUrl(requestUrl.searchParams.get('url') || '');
    if (!queryTarget) return renderErrorPage({ category: 'INVALID_URL', statusCode: 400, targetUrl: requestUrl.searchParams.get('url') || '' });
    return new Response(null, { status: 302, headers: {
      Location: toProxyUrl(queryTarget, queryTarget, requestUrl.origin),
      'Cache-Control': 'no-store',
    }});
  }

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: {
      'Access-Control-Allow-Origin': requestUrl.origin,
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS, HEAD',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Max-Age': '86400',
    }});
  }

  const overrideTarget = request.headers.get('X-Shadow-Target-Url') || requestUrl.searchParams.get('url');
  const targetText = overrideTarget ? normalizeTargetUrl(overrideTarget) : extractTargetUrl(requestUrl);
  if (!targetText) {
    if (isNav) return renderErrorPage({ category: 'INVALID_URL', statusCode: 400, targetUrl: '' });
    return new Response(JSON.stringify({ error: 'Missing URL parameter' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(targetText);
    if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') throw new Error('Unsupported protocol');
  } catch {
    if (isNav) return renderErrorPage({ category: 'INVALID_URL', statusCode: 400, targetUrl: targetText });
    return new Response(JSON.stringify({ error: 'Invalid URL', targetUrl: targetText }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  }

  if (targetUrl.hostname === requestUrl.hostname && !isProxyOwnedPath(targetUrl.pathname)) {
    const refererTarget = getRefererTarget(request);
    if (refererTarget && refererTarget.hostname !== requestUrl.hostname) {
      targetUrl.protocol = refererTarget.protocol;
      targetUrl.host = refererTarget.host;
    }
  }

  const upstreamHeaders = new Headers();
  const blockedHeaders = new Set([
    'host', 'connection', 'keep-alive', 'cf-connecting-ip', 'cf-ipcountry', 'cf-ray',
    'cf-visitor', 'x-forwarded-for', 'x-forwarded-proto', 'x-real-ip', 'x-shadow-token', 'x-shadow-target-url',
    'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-user', 'origin', 'referer',
  ]);
  request.headers.forEach((value, key) => {
    const name = key.toLowerCase();
    if (blockedHeaders.has(name)) return;
    if (name === 'cookie') {
      const filtered = upstreamCookieHeader(value, targetUrl.hostname);
      if (filtered) upstreamHeaders.set('Cookie', filtered);
      return;
    }
    if (name === 'authorization' || name === 'x-auth-token') {
      const expected = env.AUTH_TOKEN ? env.AUTH_TOKEN.trim() : '';
      if (expected && value.replace(/^Bearer\s+/i, '').trim() === expected) return;
    }
    upstreamHeaders.set(key, value);
  });

  const isYouTubeHost = /(^|\.)(youtube\.com|youtu\.be|ytimg\.com|googlevideo\.com)$/i.test(targetUrl.hostname);
  const isDuckDuckGoHost = /(^|\.)duckduckgo\.com$/i.test(targetUrl.hostname);
  const isCaptchaHost = /(^|\.)(challenges\.cloudflare\.com|google\.com|gstatic\.com|hcaptcha\.com|newassets\.hcaptcha\.com)$/i.test(targetUrl.hostname);
  const parentTarget = isCaptchaHost || isDuckDuckGoHost ? getRefererTarget(request) : null;
  upstreamHeaders.set('Origin', isYouTubeHost ? 'https://www.youtube.com' : isDuckDuckGoHost ? 'https://duckduckgo.com' : parentTarget?.origin || targetUrl.origin);
  upstreamHeaders.set('Referer', isYouTubeHost ? 'https://www.youtube.com/' : parentTarget?.href || targetUrl.href);
  upstreamHeaders.set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36');
  if (isYouTubeHost) upstreamHeaders.set('Accept-Language', 'en-US,en;q=0.9');

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  let upstreamResponse: Response;
  try {
    const init: RequestInit & { duplex?: 'half' } = {
      method: request.method,
      headers: upstreamHeaders,
      body: hasBody ? request.body : undefined,
      redirect: 'manual',
    };
    if (hasBody) init.duplex = 'half';
    upstreamResponse = await fetch(targetUrl.href, init);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (isNav) {
      const isTimeout = /timeout|timed out/i.test(detail);
      const category = isTimeout ? 'TIMEOUT' : 'CONNECTION_ERROR';
      return renderErrorPage({ category, statusCode: isTimeout ? 504 : 502, targetUrl: targetUrl.href, detail });
    }
    return new Response(JSON.stringify({ error: 'Fetch Failed', targetUrl: targetUrl.href, detail }), {
      status: 502, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }

  if (isNav && upstreamResponse.status >= 400) {
    if (upstreamResponse.status === 400) {
      return renderErrorPage({ category: 'BAD_REQUEST', statusCode: 400, targetUrl: targetUrl.href });
    }
    if (upstreamResponse.status === 403 || upstreamResponse.status === 429) {
      return renderErrorPage({ category: 'BLOCKED', statusCode: upstreamResponse.status, targetUrl: targetUrl.href });
    }
    if (upstreamResponse.status === 404) {
      return renderErrorPage({ category: 'OFFLINE', statusCode: 404, targetUrl: targetUrl.href });
    }
    if (upstreamResponse.status >= 500) {
      return renderErrorPage({ category: 'SERVER_ERROR', statusCode: upstreamResponse.status, targetUrl: targetUrl.href });
    }
  }

  const headers = new Headers(upstreamResponse.headers);
  preserveProxyCookies(headers, targetUrl.hostname);
  const isGitHubAssetsHost = targetUrl.hostname === 'githubassets.com' || targetUrl.hostname.endsWith('.githubassets.com');
  for (const name of [
    'content-security-policy', 'content-security-policy-report-only', 'x-frame-options',
    'cross-origin-embedder-policy', 'cross-origin-opener-policy', 'cross-origin-resource-policy',
    'strict-transport-security',
  ]) {
    if (isGitHubAssetsHost && name.startsWith('cross-origin-')) continue;
    headers.delete(name);
  }

  const finalUrl = upstreamResponse.url ? new URL(upstreamResponse.url) : new URL(targetUrl.href);
  if (targetUrl.pathname.endsWith('/') && finalUrl.pathname === targetUrl.pathname.slice(0, -1)) {
    finalUrl.pathname += '/';
  }
  const location = headers.get('location');
  if (location) {
    try {
      const unwrappedLocation = unwrapTargetUrl(location, requestUrl.origin);
      const resolvedLocation = new URL(unwrappedLocation, finalUrl.href);
      headers.set('Location', toProxyUrl(resolvedLocation.href, finalUrl, requestUrl.origin));
    } catch { /* Keep an invalid upstream Location from breaking the response. */ }
  }

  if (!isGitHubAssetsHost) {
    headers.set('Access-Control-Allow-Origin', request.headers.get('Origin') || requestUrl.origin);
    headers.set('Access-Control-Allow-Credentials', 'true');
    headers.set('Access-Control-Expose-Headers', '*');
  }
  for (const name of ['accept-ranges', 'content-range']) {
    const value = upstreamResponse.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (isNav && env.AUTH_TOKEN) headers.append('Set-Cookie', await buildSessionCookieHeader(env, requestUrl.protocol === 'https:'));

  const contentType = headers.get('content-type') || '';
  if (contentType.toLowerCase().includes('text/html') && upstreamResponse.body) {
    headers.delete('content-length');
    const rewriter = new HTMLRewriter()
      .on('head', new HeadInjector(generateClientScript(finalUrl, requestUrl.origin)))
      .on('img[src]', new AttributeRewriter('src', finalUrl.href, requestUrl.origin, false, true))
      .on('video[src]', new AttributeRewriter('src', finalUrl.href, requestUrl.origin, false, true))
      .on('audio[src]', new AttributeRewriter('src', finalUrl.href, requestUrl.origin, false, true))
      .on('source[src]', new AttributeRewriter('src', finalUrl.href, requestUrl.origin, false, true))
      .on('video[poster]', new AttributeRewriter('poster', finalUrl.href, requestUrl.origin, false, true))
      .on('img[srcset]', new AttributeRewriter('srcset', finalUrl.href, requestUrl.origin, true, true))
      .on('source[srcset]', new AttributeRewriter('srcset', finalUrl.href, requestUrl.origin, true, true))
      .on('[href]', new AttributeRewriter('href', finalUrl.href, requestUrl.origin))
      .on('[src]', new AttributeRewriter('src', finalUrl.href, requestUrl.origin))
      .on('[action]', new AttributeRewriter('action', finalUrl.href, requestUrl.origin))
      .on('[poster]', new AttributeRewriter('poster', finalUrl.href, requestUrl.origin))
      .on('[data-src]', new AttributeRewriter('data-src', finalUrl.href, requestUrl.origin))
      .on('[srcset]', new AttributeRewriter('srcset', finalUrl.href, requestUrl.origin, true))
      .on('[integrity]', new RemoveAttributeRewriter('integrity'))
      .on('[nonce]', new RemoveAttributeRewriter('nonce'))
      .on('[crossorigin]', new RemoveAttributeRewriter('crossorigin'))
      .on('[style]', new InlineStyleRewriter(finalUrl.href, requestUrl.origin))
      .on('style', new StyleElementRewriter(finalUrl.href, requestUrl.origin));
    return rewriter.transform(new Response(upstreamResponse.body, {
      status: upstreamResponse.status, statusText: upstreamResponse.statusText, headers,
    }));
  }

  if (contentType.toLowerCase().includes('text/css') && upstreamResponse.body) {
    const css = await upstreamResponse.text();
    headers.delete('content-length');
    return new Response(rewriteCssReferences(css, finalUrl.href, requestUrl.origin), {
      status: upstreamResponse.status, statusText: upstreamResponse.statusText, headers,
    });
  }

  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status, statusText: upstreamResponse.statusText, headers,
  });
}

const LOCAL_PATHS = new Set([
  '/', '/index.html', '/login', '/login.html', '/browse', '/browse.html', '/terms', '/terms.html', '/tos', '/tos.html',
  '/changelog', '/changelog.html', '/api/auth', '/sw.js', '/proxy',
]);
const PUBLIC_DOCUMENTS = new Map([
  ['/terms', '/tos.html'],
  ['/terms.html', '/tos.html'],
  ['/tos', '/tos.html'],
  ['/tos.html', '/tos.html'],
  ['/changelog', '/changelog.html'],
  ['/changelog.html', '/changelog.html'],
]);
function getRefererTarget(request: Request): URL | null {
  try {
    const referrer = new URL(request.headers.get('Referer') || '');
    const queryTarget = referrer.searchParams.get('url');
    if (queryTarget) return new URL(queryTarget);
    const pathTarget = extractTargetUrl(referrer);
    return pathTarget ? new URL(pathTarget) : null;
  } catch { return null; }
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

    if (url.pathname === '/tos' || url.pathname === '/tos.html') {
      return Response.redirect(`${url.origin}/terms${url.search}`, 301);
    }

    const publicDocument = PUBLIC_DOCUMENTS.get(url.pathname);
    if (publicDocument) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
      }
      if (!env.ASSETS) return new Response('Page not found', { status: 404 });
      const assetRequest = new Request(new URL(publicDocument, request.url), {
        method: request.method,
        headers: request.headers,
        redirect: 'manual',
      });
      const assetResponse = await env.ASSETS.fetch(assetRequest);
      const headers = new Headers(assetResponse.headers);
      headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      headers.delete('Location');
      const status = assetResponse.status >= 300 && assetResponse.status < 400 ? 200 : assetResponse.status;
      return new Response(request.method === 'HEAD' ? null : assetResponse.body, {
        status,
        statusText: status === assetResponse.status ? assetResponse.statusText : 'OK',
        headers,
      });
    }

    if (url.pathname === '/login' || url.pathname === '/login.html') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
      }
      if (env.ASSETS) {
        const assetRequest = new Request(new URL('/login.html', request.url), {
          method: request.method, headers: request.headers, redirect: 'manual',
        });
        const assetResponse = await env.ASSETS.fetch(assetRequest);
        const headers = new Headers(assetResponse.headers);
        headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        headers.delete('Location');
        return new Response(assetResponse.body, { status: 200, headers });
      }
      return new Response('Login page not found', { status: 404 });
    }

    if (url.pathname.startsWith('/api/auth')) return handleAuth(request, env);
    if (url.pathname === '/favicon.ico' || url.pathname === '/sw.js') {
      if (env.ASSETS) return env.ASSETS.fetch(request);
    }

    if (!LOCAL_PATHS.has(url.pathname) && !url.pathname.startsWith('/api/auth/') && !url.pathname.startsWith('/proxy/')) {
      const refererTarget = getRefererTarget(request);
      if (refererTarget) {
        try {
          const resolved = new URL(url.pathname + url.search, refererTarget);
          const proxiedRequest = new Request(toProxyUrl(resolved.href, refererTarget, url.origin), request);
          return handleProxy(proxiedRequest, env);
        } catch { /* Continue to app routes. */ }
      }
    }

    if (url.pathname === '/proxy' || url.pathname.startsWith('/proxy/')) {
      return handleProxy(request, env);
    }

    const authenticated = await checkAuth(request, env);
    if (!authenticated) {
      return new Response(null, { status: 302, headers: {
        Location: '/login',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      }});
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (env.ASSETS) {
        const assetRequest = new Request(new URL('/index.html', request.url), request);
        const assetResponse = await env.ASSETS.fetch(assetRequest);
        const headers = new Headers(assetResponse.headers);
        headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        if (env.AUTH_TOKEN) headers.set('Set-Cookie', await buildSessionCookieHeader(env, isHttps));
        return new Response(assetResponse.body, { status: assetResponse.status, statusText: assetResponse.statusText, headers });
      }
    }

    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Not Found', { status: 404 });
  },
};
