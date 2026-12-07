# mgread-proxy

Vercel proxy for mgread.io — images served directly from origin, Vercel only handles HTML/CSS/JS.

## How it works

- **HTML/CSS/JS/JSON**: Proxied through Vercel, compressed, cached at edge
- **Images**: NOT proxied — URLs kept pointing at `mgread.io` so browsers fetch directly from origin. Any image request that hits Vercel gets a 302 redirect back to origin.
- **Navigation links**: Rewritten to relative paths so browsing stays on the proxy
- **Trackers**: GA, GTM, FB Pixel, Clarity stripped from HTML

This means Vercel bandwidth is used only for small text responses, not the heavy manga images.

## Deploy

```bash
cd mgread-proxy
npx vercel --prod
```

## Data cost breakdown

| What | Where it loads from | Vercel bandwidth |
|------|-------------------|-----------------|
| HTML pages | Vercel (proxied + compressed) | ~20-80KB/page |
| CSS/JS | Vercel (proxied, cached at edge) | First load only |
| Manga images | Directly from mgread.io | Zero |
| Cover images | Directly from mgread.io | Zero |
| Tracking scripts | Blocked (204) | Zero |

## Cache tiers

| Content | Edge TTL | Browser TTL |
|---------|----------|-------------|
| Static (js, css, fonts) | 30 days | 30 days (immutable) |
| Chapter pages | 7 days | 1 day |
| HTML pages | 1 hour | 5 min |
| JSON/API | 5 min | 1 min |
| Images | N/A — not proxied | N/A |
