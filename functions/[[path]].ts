/**
 * Cloudflare Pages Adapter ([[path]].ts)
 *
 * Intercepts all requests on Cloudflare Pages (*.pages.dev) and routes
 * them to the primary Worker handler in src/index.ts.
 * Wraps context.next() into env.ASSETS so static assets in public/
 * resolve automatically without code duplication.
 */

import worker, { Env } from '../src/index';

interface PagesContext {
  request: Request;
  functionPath: string;
  waitUntil: (promise: Promise<unknown>) => void;
  next: (input?: Request | string, init?: RequestInit) => Promise<Response>;
  env: Env;
  params: Record<string, string | string[]>;
  data: Record<string, unknown>;
}

export const onRequest = async (context: PagesContext): Promise<Response> => {
  // Bridge Pages context.next() into the Worker ASSETS Fetcher interface
  const envWithAssets: Env = {
    ...context.env,
    ASSETS: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const inputUrl = input instanceof Request
          ? new URL(input.url)
          : new URL(input.toString(), context.request.url);
        const staticPaths = new Set([
          '/', '/index.html', '/login.html', '/tos.html', '/changelog.html', '/sw.js', '/favicon.ico',
        ]);
        if (!staticPaths.has(inputUrl.pathname)) {
          return new Response('Not Found', { status: 404 });
        }

        const requestInit: RequestInit = { ...(init || {}), redirect: 'manual' };
        const req = input instanceof Request
          ? new Request(input, requestInit)
          : new Request(inputUrl, requestInit);

        let res = await context.next(req);
        const shouldRetry = res.status === 404 || [301, 302, 307, 308].includes(res.status);

        if (shouldRetry && (req.method === 'GET' || req.method === 'HEAD')) {
          const extensionlessPath = inputUrl.pathname.replace(/\.html$/i, '') || '/';
          const htmlPath = extensionlessPath === '/' ? '/index.html' : `${extensionlessPath}.html`;
          const candidates = [extensionlessPath, htmlPath];
          if (extensionlessPath === '/index') candidates.push('/');

          const tried = new Set([inputUrl.pathname]);
          for (const pathname of candidates) {
            if (tried.has(pathname)) continue;
            tried.add(pathname);
            const candidateUrl = new URL(inputUrl.href);
            candidateUrl.pathname = pathname;
            const retryRequest = new Request(candidateUrl, {
              method: req.method,
              headers: req.headers,
              redirect: 'manual',
            });
            res = await context.next(retryRequest);
            if (res.status === 200) break;
            if (res.status !== 404 && ![301, 302, 307, 308].includes(res.status)) break;
          }
        }

        const htmlPaths = new Set([
          '/', '/index', '/index.html', '/login', '/login.html',
          '/tos', '/tos.html', '/changelog', '/changelog.html',
        ]);
        if (res.status === 200 && (htmlPaths.has(inputUrl.pathname) || /\.html$/i.test(inputUrl.pathname))) {
          const headers = new Headers(res.headers);
          headers.set('Content-Type', 'text/html; charset=utf-8');
          res = new Response(res.body, { status: res.status, statusText: res.statusText, headers });
        }
        return res;
      },
      connect: () => {
        throw new Error('Socket connection not supported on ASSETS binding');
      },
    },
  };

  const requestUrl = new URL(context.request.url);
  const isPathBasedProxyRequest = requestUrl.pathname.startsWith('/proxy/');
  let workerUrl = requestUrl;
  if (isPathBasedProxyRequest) {
    const targetPath = requestUrl.pathname.slice('/proxy/'.length)
      .replace(/^(https?):\/(?!\/)/i, '$1://');
    const targetFullUrl = targetPath + requestUrl.search;
    workerUrl = new URL('/proxy', requestUrl.origin);
    workerUrl.searchParams.set('url', targetFullUrl);
  }

  const requestInit: RequestInit & { duplex?: 'half' } = {
    method: context.request.method,
    headers: context.request.headers,
    body: context.request.method === 'GET' || context.request.method === 'HEAD'
      ? undefined
      : context.request.body,
    redirect: 'manual',
  };
  if (requestInit.body) requestInit.duplex = 'half';
  const req = new Request(workerUrl, requestInit);

  let response = await worker.fetch(
    req,
    envWithAssets,
    context as unknown as ExecutionContext
  );

  // src/index.ts canonicalizes /proxy?url=... back to /proxy/<target>. Resolve
  // that one internal redirect here so Pages does not send it through its edge router.
  if (isPathBasedProxyRequest && response.status === 302) {
    const location = response.headers.get('Location');
    if (location) {
      try {
        const canonicalUrl = new URL(location, requestUrl.origin);
        if (canonicalUrl.origin === requestUrl.origin && canonicalUrl.pathname.startsWith('/proxy/')) {
          canonicalUrl.pathname = canonicalUrl.pathname.replace(/^\/proxy\/(https?):\/(?!\/)/i, '/proxy/$1://');
          const redirectedMethod = context.request.method === 'HEAD' ? 'HEAD' : 'GET';
          const redirectedHeaders = new Headers(context.request.headers);
          for (const header of ['content-length', 'content-type', 'content-encoding']) redirectedHeaders.delete(header);
          const canonicalRequest = new Request(canonicalUrl, {
            method: redirectedMethod,
            headers: redirectedHeaders,
            redirect: 'manual',
          });
          response = await worker.fetch(canonicalRequest, envWithAssets, context as unknown as ExecutionContext);
        }
      } catch {
        // Leave any malformed redirect for the browser to handle normally.
      }
    }
  }

  return response;
};
