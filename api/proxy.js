const https = require("https");
const http = require("http");
const { URL } = require("url");
const zlib = require("zlib");

const ORIGIN = "https://mgread.io";
const ORIGIN_HOST = "mgread.io";

// Content types that should have URL rewriting applied
const REWRITABLE = /^text\/|\/javascript|\/json|\/xml/;

// Content types eligible for aggressive compression
const COMPRESSIBLE = /^text\/|\/javascript|\/json|\/xml|\/svg/;

// Assets that can be cached for a long time on Vercel edge
const LONG_CACHE = /\.(js|css|woff2?|ttf|eot|ico|svg)(\?|$)/;

// Image/media extensions — these should NOT be proxied; redirect to origin
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)(\?|$)/i;
const MEDIA_PATH = /\/wp-content\/uploads\//i;

const MAX_BODY = 5 * 1024 * 1024; // 5MB safety cap for text content

module.exports = async function handler(req, res) {
  try {
    const path = req.url || "/";

    // Block tracking/analytics requests
    if (isBlockedPath(path)) {
      res.statusCode = 204;
      res.end();
      return;
    }

    // Images & media: redirect directly to origin — Vercel never touches the bytes
    if (IMAGE_EXT.test(path) || (MEDIA_PATH.test(path) && !path.endsWith(".css") && !path.endsWith(".js"))) {
      res.statusCode = 302;
      res.setHeader("Location", ORIGIN + path);
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.end();
      return;
    }

    const targetUrl = ORIGIN + path;
    const parsed = new URL(targetUrl);

    const headers = buildUpstreamHeaders(req, parsed);

    const body = await proxyRequest(parsed, headers, req.method, req);

    // Set response status
    res.statusCode = body.statusCode;

    // Determine cache headers based on content type
    const contentType = body.headers["content-type"] || "";

    // If origin somehow returned an image, redirect instead of proxying
    if (contentType.startsWith("image/")) {
      res.statusCode = 302;
      res.setHeader("Location", ORIGIN + path);
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.end();
      return;
    }

    const cacheControl = getCacheControl(path, contentType);

    // Copy safe response headers
    const skipHeaders = new Set([
      "transfer-encoding",
      "connection",
      "keep-alive",
      "content-security-policy",
      "strict-transport-security",
      "x-frame-options",
      "content-encoding",
      "content-length",
    ]);

    for (const [key, val] of Object.entries(body.headers)) {
      if (skipHeaders.has(key)) continue;
      res.setHeader(key, val);
    }

    res.setHeader("Cache-Control", cacheControl);
    res.setHeader("X-Proxy", "mgread-proxy");

    // Handle redirects — rewrite Location to point at proxy
    if (body.headers["location"]) {
      const loc = body.headers["location"]
        .replace(/https?:\/\/(www\.)?mgread\.io/g, "");
      res.setHeader("Location", loc);
    }

    let data = body.data;

    // If Cloudflare challenge page, pass it through as-is so browser can solve it.
    // The challenge sets cf_clearance cookie which subsequent requests will carry.
    const isChallenge = body.statusCode === 403 && data &&
      data.toString("utf-8").includes("challenge-platform");
    if (isChallenge) {
      // Rewrite challenge page URLs to stay on proxy domain
      let html = data.toString("utf-8");
      // Fix the challenge script src to point at origin
      html = html.replace(
        /src\s*=\s*'\/cdn-cgi\//g,
        `src='${ORIGIN}/cdn-cgi/`
      );
      data = Buffer.from(html, "utf-8");
      res.setHeader("Content-Type", "text/html; charset=UTF-8");
      res.setHeader("Content-Length", data.length);
      res.end(data);
      return;
    }

    // Rewrite URLs in HTML/JS/CSS so navigation stays on proxy,
    // but images point directly at origin
    if (REWRITABLE.test(contentType) && data && data.length > 0) {
      let text = data.toString("utf-8");
      text = rewriteUrls(text);
      text = stripTrackers(text);
      data = Buffer.from(text, "utf-8");
    }

    // Compress response if client accepts it
    const acceptEncoding = req.headers["accept-encoding"] || "";
    if (COMPRESSIBLE.test(contentType) && data && data.length > 1024) {
      if (acceptEncoding.includes("br")) {
        res.setHeader("Content-Encoding", "br");
        data = zlib.brotliCompressSync(data, {
          params: {
            [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
          },
        });
      } else if (acceptEncoding.includes("gzip")) {
        res.setHeader("Content-Encoding", "gzip");
        data = zlib.gzipSync(data, { level: 6 });
      }
    }

    res.setHeader("Content-Length", data ? data.length : 0);
    res.end(data);
  } catch (err) {
    console.error("Proxy error:", err.message);
    res.statusCode = 502;
    res.setHeader("Content-Type", "text/plain");
    res.end("Bad Gateway");
  }
};

function isBlockedPath(path) {
  const blocked = [
    "/gtag/",
    "/analytics",
    "googletagmanager.com",
    "google-analytics.com",
    "/wp-json/wp/v2/users",
    "/xmlrpc.php",
    "/wp-login.php",
    "/wp-admin",
    "facebook.com/tr",
    "/clarity.ms/",
  ];
  const lower = path.toLowerCase();
  return blocked.some((b) => lower.includes(b));
}

function buildUpstreamHeaders(req, parsed) {
  const ua = req.headers["user-agent"] ||
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

  const headers = {
    Host: ORIGIN_HOST,
    "User-Agent": ua,
    Accept: req.headers["accept"] || "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
    "Accept-Language": req.headers["accept-language"] || "en-US,en;q=0.9",
    "Accept-Encoding": "gzip, deflate, br",
    Referer: ORIGIN + "/",
    "Sec-Fetch-Dest": req.headers["sec-fetch-dest"] || "document",
    "Sec-Fetch-Mode": req.headers["sec-fetch-mode"] || "navigate",
    "Sec-Fetch-Site": req.headers["sec-fetch-site"] || "none",
    "Sec-Fetch-User": "?1",
    "Sec-CH-UA": req.headers["sec-ch-ua"] || '"Chromium";v="131", "Not_A Brand";v="24"',
    "Sec-CH-UA-Mobile": req.headers["sec-ch-ua-mobile"] || "?0",
    "Sec-CH-UA-Platform": req.headers["sec-ch-ua-platform"] || '"Windows"',
    "Upgrade-Insecure-Requests": "1",
    "Cache-Control": "max-age=0",
    Connection: "keep-alive",
  };

  // Forward cookies — critical for Cloudflare clearance
  if (req.headers["cookie"]) {
    headers["Cookie"] = req.headers["cookie"];
  }

  // Forward content-type for POST requests
  if (req.headers["content-type"]) {
    headers["Content-Type"] = req.headers["content-type"];
  }

  // Forward real client IP so Cloudflare sees a real user, not a datacenter
  const clientIp = req.headers["x-forwarded-for"]
    ? req.headers["x-forwarded-for"].split(",")[0].trim()
    : req.headers["x-real-ip"];
  if (clientIp) {
    headers["X-Forwarded-For"] = clientIp;
  }

  return headers;
}

function getCacheControl(path, contentType) {
  // Static assets (JS, CSS, fonts) — long cache
  if (LONG_CACHE.test(path)) {
    return "public, max-age=2592000, s-maxage=2592000, immutable";
  }

  // Manga chapter pages — readers revisit these
  if (/\/manga\/[^/]+\/chapter/i.test(path)) {
    return "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400";
  }

  // HTML pages
  if (contentType.includes("text/html")) {
    return "public, max-age=300, s-maxage=3600, stale-while-revalidate=600";
  }

  // API/JSON
  if (contentType.includes("json")) {
    return "public, max-age=60, s-maxage=300, stale-while-revalidate=120";
  }

  return "public, max-age=3600, s-maxage=86400, stale-while-revalidate=3600";
}

function rewriteUrls(text) {
  // Keep image/media URLs absolute (served directly from origin, not proxied).
  // Rewrite all other origin URLs to relative so navigation stays on proxy.
  //
  // Strategy: temporarily protect image URLs, rewrite everything else, restore.

  const placeholder = "%%MGIMG%%";
  const saved = [];

  // Save image/media URLs that must stay absolute
  text = text.replace(
    /https?:\/\/(www\.)?mgread\.io(\/wp-content\/uploads\/[^"'\s)<>]*)/gi,
    (match) => {
      saved.push(match);
      return placeholder + (saved.length - 1) + "%%";
    }
  );

  // Also save any remaining image-extension URLs
  text = text.replace(
    /https?:\/\/(www\.)?mgread\.io(\/[^"'\s)<>]*\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg)(?:\?[^"'\s)<>]*)?)/gi,
    (match) => {
      saved.push(match);
      return placeholder + (saved.length - 1) + "%%";
    }
  );

  // Rewrite remaining origin URLs to relative (navigation, API, CSS, JS)
  text = text.replace(/https?:\/\/(www\.)?mgread\.io/g, "");

  // Restore saved image URLs (absolute, pointing at origin)
  text = text.replace(/%%MGIMG%%(\d+)%%/g, (_, i) => saved[parseInt(i, 10)]);

  return text;
}

function stripTrackers(text) {
  // Remove Google Analytics / Tag Manager script blocks
  text = text.replace(
    /<script[^>]*googletagmanager\.com[^>]*>[\s\S]*?<\/script>/gi,
    ""
  );
  text = text.replace(
    /<script[^>]*google-analytics\.com[^>]*>[\s\S]*?<\/script>/gi,
    ""
  );
  text = text.replace(
    /<script[^>]*>\s*window\.dataLayer[\s\S]*?<\/script>/gi,
    ""
  );
  text = text.replace(
    /<script[^>]*>\s*function\s+gtag[\s\S]*?<\/script>/gi,
    ""
  );

  // Remove Facebook pixel
  text = text.replace(
    /<script[^>]*connect\.facebook\.net[\s\S]*?<\/script>/gi,
    ""
  );
  text = text.replace(/<noscript[^>]*><img[^>]*facebook[^>]*><\/noscript>/gi, "");

  // Remove Clarity
  text = text.replace(/<script[^>]*clarity\.ms[\s\S]*?<\/script>/gi, "");

  return text;
}

function proxyRequest(parsed, headers, method, clientReq) {
  return new Promise((resolve, reject) => {
    const mod = parsed.protocol === "https:" ? https : http;

    const opts = {
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: method || "GET",
      headers,
      timeout: 25000,
    };

    const upstream = mod.request(opts, (upstreamRes) => {
      const chunks = [];
      let totalSize = 0;

      // Handle compressed responses from origin
      let stream = upstreamRes;
      const encoding = upstreamRes.headers["content-encoding"];
      if (encoding === "gzip") {
        stream = upstreamRes.pipe(zlib.createGunzip());
      } else if (encoding === "br") {
        stream = upstreamRes.pipe(zlib.createBrotliDecompress());
      } else if (encoding === "deflate") {
        stream = upstreamRes.pipe(zlib.createInflate());
      }

      stream.on("data", (chunk) => {
        totalSize += chunk.length;
        if (totalSize <= MAX_BODY) {
          chunks.push(chunk);
        }
      });

      stream.on("end", () => {
        resolve({
          statusCode: upstreamRes.statusCode,
          headers: upstreamRes.headers,
          data: Buffer.concat(chunks),
        });
      });

      stream.on("error", reject);
    });

    upstream.on("error", reject);
    upstream.on("timeout", () => {
      upstream.destroy();
      reject(new Error("Upstream timeout"));
    });

    // Forward request body for POST/PUT
    if (method === "POST" || method === "PUT" || method === "PATCH") {
      clientReq.pipe(upstream);
    } else {
      upstream.end();
    }
  });
}
