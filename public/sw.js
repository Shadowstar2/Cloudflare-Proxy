/**
 * Browser Service Worker (sw.js)
 *
 * Intercepts network requests and rewrites relative and absolute URLs
 * to pass through the Cloudflare Worker `/proxy` endpoint.
 *
 * Injects `<base>` tags and client-side `fetch` / `XMLHttpRequest` wrappers
 * into HTML responses so SPAs and dynamic sites run seamlessly without
 * server-side parsing.
 */

const SW_VERSION = 'v1.0.0';
const clientTargetMap = new Map();

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Listen for messages from client windows to sync target URLs
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SET_TARGET_URL') {
    if (event.source && event.source.id) {
      clientTargetMap.set(event.source.id, event.data.targetUrl);
    }
  }
});

/**
 * Builds the lightweight client-side injection script
 */
function createClientWrapperScript(targetUrl, targetOrigin) {
  return `
<!-- Cloudflare Proxy Injected Client Runtime -->
<base href="${targetUrl}">
<script data-cf-proxy="true">
(function() {
  var targetUrl = ${JSON.stringify(targetUrl)};
  var targetOrigin = ${JSON.stringify(targetOrigin)};
  var proxyPrefix = window.location.origin + '/proxy?url=';

  // Inform Service Worker of current target URL
  if (navigator.serviceWorker && navigator.serviceWorker.controller) {
    navigator.serviceWorker.controller.postMessage({
      type: 'SET_TARGET_URL',
      targetUrl: targetUrl
    });
  }

  function resolveProxiedUrl(inputUrl) {
    if (!inputUrl) return inputUrl;
    var str = String(inputUrl);
    if (str.startsWith(proxyPrefix) || str.startsWith('/proxy?url=')) {
      return str;
    }
    if (str.startsWith('data:') || str.startsWith('blob:') || str.startsWith('javascript:')) {
      return str;
    }
    try {
      var absolute = new URL(str, targetUrl).href;
      return proxyPrefix + encodeURIComponent(absolute);
    } catch (e) {
      return str;
    }
  }

  // 1. Monkey-patch window.fetch
  var originalFetch = window.fetch;
  window.fetch = function(resource, init) {
    if (typeof resource === 'string' || resource instanceof URL) {
      resource = resolveProxiedUrl(resource);
    } else if (resource && resource.url) {
      try {
        var proxied = resolveProxiedUrl(resource.url);
        resource = new Request(proxied, resource);
      } catch (e) {}
    }
    return originalFetch.call(this, resource, init);
  };

  // 2. Monkey-patch XMLHttpRequest
  var originalOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url) {
    var args = Array.prototype.slice.call(arguments);
    if (url && typeof url === 'string') {
      args[1] = resolveProxiedUrl(url);
    }
    return originalOpen.apply(this, args);
  };

  // 3. Monkey-patch window.open
  var originalOpenWindow = window.open;
  window.open = function(url, target, features) {
    if (url) {
      url = resolveProxiedUrl(url);
    }
    return originalOpenWindow.call(this, url, target, features);
  };

  // 4. Monkey-patch history pushState / replaceState for SPAs
  var originalPushState = history.pushState;
  history.pushState = function(state, unused, url) {
    if (url) {
      try {
        var absolute = new URL(url, targetUrl).href;
        targetUrl = absolute;
        url = proxyPrefix + encodeURIComponent(absolute);
      } catch (e) {}
    }
    return originalPushState.call(this, state, unused, url);
  };

  var originalReplaceState = history.replaceState;
  history.replaceState = function(state, unused, url) {
    if (url) {
      try {
        var absolute = new URL(url, targetUrl).href;
        targetUrl = absolute;
        url = proxyPrefix + encodeURIComponent(absolute);
      } catch (e) {}
    }
    return originalReplaceState.call(this, state, unused, url);
  };

  // 5. Intercept anchor clicks to keep navigation inside the proxy
  document.addEventListener('click', function(e) {
    var a = e.target && e.target.closest ? e.target.closest('a') : null;
    if (a && a.href) {
      var rawHref = a.getAttribute('href');
      if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) {
        return;
      }
      if (!a.href.includes('/proxy?url=')) {
        e.preventDefault();
        try {
          var resolved = new URL(rawHref, targetUrl).href;
          window.location.href = proxyPrefix + encodeURIComponent(resolved);
        } catch (err) {
          window.location.href = proxyPrefix + encodeURIComponent(a.href);
        }
      }
    }
  }, true);

  // 6. Intercept form submissions
  document.addEventListener('submit', function(e) {
    var form = e.target;
    if (form && form.action) {
      var rawAction = form.getAttribute('action') || '';
      try {
        var resolved = new URL(rawAction, targetUrl).href;
        form.action = proxyPrefix + encodeURIComponent(resolved);
      } catch (err) {}
    }
  }, true);
})();
</script>
`;
}

/**
 * Injects `<base>` tag and wrapper script into HTML
 */
function injectHtmlWrapper(html, targetUrl, targetOrigin) {
  const injection = createClientWrapperScript(targetUrl, targetOrigin);

  // Attempt to inject immediately after <head>
  const headOpenRegex = /<head[^>]*>/i;
  const headMatch = headOpenRegex.exec(html);
  if (headMatch) {
    const insertIndex = headMatch.index + headMatch[0].length;
    return html.slice(0, insertIndex) + injection + html.slice(insertIndex);
  }

  // Attempt to inject before </head>
  const headCloseIndex = html.toLowerCase().indexOf('</head>');
  if (headCloseIndex !== -1) {
    return html.slice(0, headCloseIndex) + injection + html.slice(headCloseIndex);
  }

  // Fallback: prepend to start of document
  return injection + html;
}

/**
 * Main fetch interceptor
 */
self.addEventListener('fetch', (event) => {
  const req = event.request;
  const currentOrigin = self.location.origin;

  // Let non-GET/POST/HEAD or non-HTTP schemes proceed directly
  if (!req.url.startsWith('http://') && !req.url.startsWith('https://')) {
    return;
  }

  const reqUrl = new URL(req.url);

  // CASE 1: Request is on current origin
  if (reqUrl.origin === currentOrigin) {
    // 1a. Static landing page, service worker, or auth API -> Direct fetch
    if (
      reqUrl.pathname === '/' ||
      reqUrl.pathname === '/index.html' ||
      reqUrl.pathname === '/sw.js' ||
      reqUrl.pathname.startsWith('/api/') ||
      reqUrl.pathname === '/favicon.ico' ||
      reqUrl.pathname.endsWith('.css')
    ) {
      return; // Service worker passes through
    }

    // 1b. Direct call to /proxy
    if (reqUrl.pathname === '/proxy' || reqUrl.pathname.startsWith('/proxy/')) {
      event.respondWith(
        (async () => {
          let targetUrl = reqUrl.searchParams.get('url');
          if (!targetUrl && reqUrl.pathname.startsWith('/proxy/')) {
            targetUrl = decodeURIComponent(reqUrl.pathname.slice('/proxy/'.length));
          }

          // Remember target URL for client
          if (targetUrl) {
            if (event.clientId) clientTargetMap.set(event.clientId, targetUrl);
            if (event.resultingClientId) clientTargetMap.set(event.resultingClientId, targetUrl);
          }

          const response = await fetch(req);

          // Check for HTML response to inject wrappers
          const contentType = response.headers.get('content-type') || '';
          if (contentType.includes('text/html') && targetUrl) {
            try {
              const htmlText = await response.text();
              const targetOrigin = new URL(targetUrl).origin;
              const modifiedHtml = injectHtmlWrapper(htmlText, targetUrl, targetOrigin);

              const modifiedHeaders = new Headers(response.headers);
              modifiedHeaders.delete('content-length');

              return new Response(modifiedHtml, {
                status: response.status,
                statusText: response.statusText,
                headers: modifiedHeaders,
              });
            } catch (err) {
              // If injection fails, return original response
              return response;
            }
          }

          return response;
        })()
      );
      return;
    }

    // 1c. Relative asset requests on current origin that missed <base> (e.g. /static/bundle.js)
    const clientTarget = clientTargetMap.get(event.clientId);
    if (clientTarget) {
      event.respondWith(
        (async () => {
          try {
            const resolvedTarget = new URL(reqUrl.pathname + reqUrl.search, clientTarget).href;
            const proxiedUrl = `${currentOrigin}/proxy?url=${encodeURIComponent(resolvedTarget)}`;
            return fetch(new Request(proxiedUrl, req));
          } catch {
            return fetch(req);
          }
        })()
      );
      return;
    }

    return;
  }

  // CASE 2: Cross-origin request made by a proxied page (e.g. CDNs, APIs, assets)
  // Rewrite directly to /proxy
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
