const https = require("https");
const http = require("http");
const { URL } = require("url");
const zlib = require("zlib");

const ORIGIN = "https://mgread.io";
const ORIGIN_HOST = "mgread.io";

const REWRITABLE = /^text\/|\/javascript|\/json|\/xml/;
const COMPRESSIBLE = /^text\/|\/javascript|\/json|\/xml|\/svg/;

const LONG_CACHE = /\.(js|css|woff2?|ttf|eot|ico|svg)(\?|$)/;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|ico)(\?|$)/i;
const MEDIA_PATH = /\/wp-content\/uploads\//i;

const MAX_BODY = 15 * 1024 * 1024;

module.exports = async function handler(req, res) {
  try {
    const path = req.url || "/";

    if (isBlockedPath(path)) {
      res.statusCode = 204;
      res.end();
      return;
    }

    const targetUrl = ORIGIN + path;
    const parsed = new URL(targetUrl);
    const headers = buildUpstreamHeaders(req, parsed);
    const body = await proxyRequest(parsed, headers, req.method, req);

    res.statusCode = body.statusCode;

    const contentType = body.headers["content-type"] || "";
    const cacheControl = getCacheControl(path, contentType);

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

    if (body.headers["location"]) {
      const loc = body.headers["location"]
        .replace(/https?:\/\/(www\.)?mgread\.io/g, "");
      res.setHeader("Location", loc);
    }

    let data = body.data;

    // Cloudflare challenge — pass through so the browser can solve it
    const isChallenge =
      body.statusCode === 403 &&
      data &&
      data.toString("utf-8").includes("challenge-platform");
    if (isChallenge) {
      let html = data.toString("utf-8");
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

    // For images / binary — just stream through with cache headers, no rewriting
    if (contentType.startsWith("image/") || contentType.startsWith("font/") ||
        contentType === "application/octet-stream") {
      res.setHeader("Content-Length", data.length);
      res.end(data);
      return;
    }

    // Rewrite URLs in text content so everything routes through proxy
    if (REWRITABLE.test(contentType) && data && data.length > 0) {
      let text = data.toString("utf-8");
      text = rewriteUrls(text);
      text = stripTrackers(text);
      data = Buffer.from(text, "utf-8");
    }

    // Compress text responses
    const acceptEncoding = req.headers["accept-encoding"] || "";
    if (COMPRESSIBLE.test(contentType) && data && data.length > 1024) {
      if (acceptEncoding.includes("br")) {
        res.setHeader("Content-Encoding", "br");
        data = zlib.brotliCompressSync(data, {
          params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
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
  const ua =
    req.headers["user-agent"] ||
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

  const headers = {
    Host: ORIGIN_HOST,
    "User-Agent": ua,
    Accept:
      req.headers["accept"] ||
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
    "Accept-Language": req.headers["accept-language"] || "en-US,en;q=0.9",
    "Accept-Encoding": "gzip, deflate, br",
    Referer: ORIGIN + "/",
    "Sec-Fetch-Dest": req.headers["sec-fetch-dest"] || "document",
    "Sec-Fetch-Mode": req.headers["sec-fetch-mode"] || "navigate",
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-User": "?1",
    "Sec-CH-UA":
      req.headers["sec-ch-ua"] ||
      '"Chromium";v="131", "Not_A Brand";v="24"',
    "Sec-CH-UA-Mobile": req.headers["sec-ch-ua-mobile"] || "?0",
    "Sec-CH-UA-Platform": req.headers["sec-ch-ua-platform"] || '"Windows"',
    "Upgrade-Insecure-Requests": "1",
    Connection: "keep-alive",
  };

  if (req.headers["cookie"]) {
    headers["Cookie"] = req.headers["cookie"];
  }
  if (req.headers["content-type"]) {
    headers["Content-Type"] = req.headers["content-type"];
  }

  const clientIp = req.headers["x-forwarded-for"]
    ? req.headers["x-forwarded-for"].split(",")[0].trim()
    : req.headers["x-real-ip"];
  if (clientIp) {
    headers["X-Forwarded-For"] = clientIp;
  }

  return headers;
}

function getCacheControl(path, contentType) {
  // Images — aggressive edge cache, Vercel fetches once then serves from CDN
  if (IMAGE_EXT.test(path) || MEDIA_PATH.test(path) || contentType.startsWith("image/")) {
    return "public, max-age=2592000, s-maxage=2592000, stale-while-revalidate=604800";
  }

  if (LONG_CACHE.test(path)) {
    return "public, max-age=2592000, s-maxage=2592000, immutable";
  }

  if (/\/manga\/[^/]+\/chapter/i.test(path)) {
    return "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400";
  }

  if (contentType.includes("text/html")) {
    return "public, max-age=300, s-maxage=3600, stale-while-revalidate=600";
  }

  if (contentType.includes("json")) {
    return "public, max-age=60, s-maxage=300, stale-while-revalidate=120";
  }

  return "public, max-age=3600, s-maxage=86400, stale-while-revalidate=3600";
}

function rewriteUrls(text) {
  // All origin URLs become relative — everything goes through the proxy
  text = text.replace(/https?:\/\/(www\.)?mgread\.io/g, "");
  return text;
}

function stripTrackers(text) {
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
  text = text.replace(
    /<script[^>]*connect\.facebook\.net[\s\S]*?<\/script>/gi,
    ""
  );
  text = text.replace(
    /<noscript[^>]*><img[^>]*facebook[^>]*><\/noscript>/gi,
    ""
  );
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

    if (method === "POST" || method === "PUT" || method === "PATCH") {
      clientReq.pipe(upstream);
    } else {
      upstream.end();
    }
  });
}
