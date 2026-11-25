# Cloudflare Workers & Pages Edge URL Proxy

A lightweight, zero-memory streaming Web URL Proxy with client-side Service Worker URL rewriting, built with **TypeScript**, **HTMLRewriter**, **Cloudflare Workers Static Assets**, and **Cloudflare Pages Functions**.

Engineered to support **~5 concurrent users within Cloudflare's free tier** (100,000 requests/day and 10ms CPU time per invocation) and to handle complex, dynamic applications (such as YouTube and modern SPAs).

---

## ⚡ Free-Tier Architecture & Optimizations

- **0-Memory Stream Relay (`src/index.ts`)**:
  Pipes response bodies directly from upstream via `response.body` (ReadableStream) without buffering in Worker RAM.
- **Streaming `HTMLRewriter`**:
  Uses Cloudflare's native Rust/C++ stream engine to rewrite `href`, `src`, `action`, `poster`, and `srcset` across HTML elements (`<a>`, `<link>`, `<script>`, `<img>`, `<iframe>`, `<form>`, `<video>`, `<audio>`, `<source>`) without server-side memory buffering.
- **YouTube & Media Streaming Support**:
  Forwards HTTP `Range` and `If-Range` headers and preserves `Accept-Ranges` and `Content-Range` so video/audio players stream partial content (206) seamlessly.
- **Dedicated Login Gate & 1-Hour Sliding Session**:
  Protects `/`, `/index.html`, and `/proxy` behind a clean `/login` gate. The session cookie (`cf_proxy_token`) is configured with `Max-Age=3600` and automatically slides/refreshes on top-level page navigations, expiring after 1 hour of inactivity.
- **Browser Service Worker (`public/sw.js`)**:
  Captures rogue root-relative requests (e.g. YouTube's `/s/player/...` or `/youtubei/...`) and resolves them against the active tab's target origin. Injects client-side execution wrappers for SPAs (`fetch`, `XMLHttpRequest`, `history.pushState`, etc.).
- **Dual Deployment Support**:
  Deploy to Cloudflare Workers (`*.workers.dev`) using `wrangler.toml` or to Cloudflare Pages (`*.pages.dev`) via `functions/[[path]].ts`.

---

## 📂 Project Structure

```
├── functions/
│   └── [[path]].ts      # Cloudflare Pages adapter (routes Pages requests to Worker)
├── public/
│   ├── index.html       # Clean proxy search & URL launch bar
│   ├── login.html       # Dedicated 1-hour sliding passphrase gate
│   └── sw.js            # Browser Service Worker (fetch interceptor & rogue router)
├── src/
│   └── index.ts         # Edge relay worker (HTMLRewriter, streaming, 1h sliding auth)
├── .dev.vars.example    # Example local environment variables
├── .dev.vars            # Local secrets (git-ignored)
├── .gitignore           # Git ignore list
├── package.json         # Scripts and dev dependencies (Wrangler, TS)
├── tsconfig.json        # TypeScript configuration
├── wrangler.toml        # Cloudflare Workers + Static Assets config
└── README.md            # Setup and deployment documentation
```

---

## 🚀 Getting Started

### 1. Install Dependencies
```bash
npm install
```

### 2. Configure Local Secrets
Create or edit `.dev.vars` (copied from `.dev.vars.example`):
```ini
AUTH_TOKEN=secret123
```

### 3. Run Locally
```bash
npm run dev
# or: npx wrangler dev
```
Open [http://localhost:8787](http://localhost:8787).
- Unauthenticated requests will redirect to `/login`.
- Enter your passphrase (e.g. `secret123`) to unlock your 1-hour sliding session.
- Browse any site (e.g. `youtube.com`, `wikipedia.org`, or search queries).

---

## 🚢 Deployment Options

### Option A: Cloudflare Workers (*.workers.dev)
1. Set the production secret:
   ```bash
   npx wrangler secret put AUTH_TOKEN
   ```
2. Deploy the Worker and Static Assets:
   ```bash
   npm run deploy
   ```

### Option B: Cloudflare Pages (*.pages.dev)
1. Push this repository to GitHub or GitLab.
2. In the Cloudflare Dashboard, navigate to **Compute (Workers) > Pages > Create a project**.
3. Select your repository:
   - **Build command**: `npm run build`
   - **Build output directory**: `public`
4. In **Settings > Environment variables**, add `AUTH_TOKEN` as an encrypted secret.
5. Cloudflare Pages automatically detects `functions/[[path]].ts` and serves both the static UI and proxy functions seamlessly!
