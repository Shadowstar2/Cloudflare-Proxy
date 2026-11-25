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
        if (typeof input === 'string' || input instanceof URL) {
          return context.next(input.toString(), init);
        }
        return context.next(input, init);
      },
      connect: () => {
        throw new Error('Socket connection not supported on ASSETS binding');
      },
    },
  };

  return worker.fetch(
    context.request,
    envWithAssets,
    context as unknown as ExecutionContext
  );
};
