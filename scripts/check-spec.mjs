#!/usr/bin/env node
/**
 * Specification Audit Checker for spamofthetimes.com
 *
 * Compares scripts/spec-audit.json against:
 *   --upstream       Live checklist & changelog from https://mcp.specification.website/mcp
 *   --build [dir]    Built static site (default: site/dist)
 *   --live [url]     Live production HTTP responses (default: spec.site_url)
 *   --all            Run --upstream, --build, and --live
 *   --json           Emit machine-readable JSON report to stdout
 *   --markdown       Emit human-readable Markdown checklist to stdout
 *
 * Exit codes:
 *   0  No regressions and no untracked upstream items
 *   1  One or more `pass` items regressed, upstream drift detected, or invalid contract
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTRACT_PATH = path.join(__dirname, "spec-audit.json");
const VALID_STATUSES = new Set(["pass", "partial", "fail", "na", "wontfix", "external"]);
const VALID_PRIORITIES = new Set(["required", "avoid", "recommended", "optional"]);
const VALID_CHECKS = new Set(["auto-build", "auto-live", "manual"]);
const EXPECTED_CATEGORIES = {
  foundations: 23, seo: 14, accessibility: 37, security: 25,
  "well-known": 14, "agent-readiness": 26, performance: 27,
  privacy: 7, resilience: 9, internationalisation: 13,
};

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    upstream: false,
    build: false,
    buildDir: "site/dist",
    live: false,
    liveUrl: null,
    json: false,
    markdown: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--all") {
      opts.upstream = true;
      opts.build = true;
      opts.live = true;
    } else if (arg === "--upstream") {
      opts.upstream = true;
    } else if (arg === "--build") {
      opts.build = true;
      if (argv[i + 1] && !argv[i + 1].startsWith("--")) {
        opts.buildDir = argv[++i];
      }
    } else if (arg === "--live") {
      opts.live = true;
      if (argv[i + 1] && !argv[i + 1].startsWith("--")) {
        opts.liveUrl = argv[++i];
      }
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--markdown" || arg === "--md") {
      opts.markdown = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(`Usage: node scripts/check-spec.mjs [--upstream] [--build [dir]] [--live [url]] [--all] [--json] [--markdown]`);
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }

  return opts;
}

// ---------------------------------------------------------------------------
// Contract loading & validation
// ---------------------------------------------------------------------------

function loadContract() {
  const raw = fs.readFileSync(CONTRACT_PATH, "utf8");
  const contract = JSON.parse(raw);
  const errors = [];

  if (!contract.spec || !contract.items || typeof contract.items !== "object") {
    errors.push("Contract must contain top-level `spec` and `items` objects.");
    return { contract, errors };
  }

  for (const [category, expected] of Object.entries(EXPECTED_CATEGORIES)) {
    const count = Object.values(contract.items).filter(item => item.category === category).length;
    if (count !== expected) errors.push(`${category}: expected ${expected} checklist items, found ${count}`);
  }
  for (const [id, item] of Object.entries(contract.items)) {
    if (!Object.hasOwn(EXPECTED_CATEGORIES, item.category)) errors.push(`${id}: unknown category`);
    if (!item.notes?.trim()) errors.push(`${id}: missing audit evidence or rationale`);
    if (!VALID_STATUSES.has(item.status)) {
      errors.push(`${id}: invalid status "${item.status}"`);
    }
    if (!VALID_PRIORITIES.has(item.priority)) {
      errors.push(`${id}: invalid priority "${item.priority}"`);
    }
    if (!VALID_CHECKS.has(item.check)) {
      errors.push(`${id}: invalid check "${item.check}"`);
    }
  }

  return { contract, errors };
}

// ---------------------------------------------------------------------------
// Upstream sync via specification.website MCP (Streamable HTTP JSON-RPC 2.0)
// ---------------------------------------------------------------------------

async function callMcpTool(mcpUrl, name, args = {}) {
  const res = await fetch(mcpUrl, {
    signal: AbortSignal.timeout(20000),
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });

  if (!res.ok) {
    throw new Error(`MCP HTTP ${res.status} calling ${name}`);
  }

  const contentType = res.headers.get("content-type") || "";
  const bodyText = await res.text();
  let payload;

  if (contentType.includes("text/event-stream")) {
    const dataLines = bodyText
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    payload = JSON.parse(dataLines[dataLines.length - 1]);
  } else {
    payload = JSON.parse(bodyText);
  }

  if (payload.error) {
    throw new Error(`MCP error (${name}): ${payload.error.message || JSON.stringify(payload.error)}`);
  }

  const textParts = (payload.result?.content || [])
    .filter((c) => c.type === "text")
    .map((c) => c.text);
  return textParts.join("\n");
}

function parseTopicsFromMcpText(text) {
  // Handle JSON payloads if the server returns structured JSON
  try {
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : parsed.topics || parsed.items || [];
    if (Array.isArray(list) && list.length > 0 && (list[0].slug || list[0].id)) {
      return list.map((t) => ({
        id: String(t.slug || t.id).split("/").pop(),
        priority: String(t.status || t.priority || "").toLowerCase(),
        category: String(t.category || "").toLowerCase(),
      }));
    }
  } catch {
    // Fall through to Markdown parsing
  }

  // Parse Markdown checklist or topic list lines such as:
  // - [ ] [HSTS](https://specification.website/security/hsts/) (`Required`)
  // or | `hsts` | Required | ...
  const topics = new Map();
  let currentPriority = "";

  for (const line of text.split(/\r?\n/)) {
    const headingMatch = line.match(/^#{2,4}\s+(Required|Recommended|Optional|Avoid)\b/i);
    if (headingMatch) {
      currentPriority = headingMatch[1].toLowerCase();
      continue;
    }

    const urlMatch = line.match(/specification\.website\/(?:spec\/)?([a-z0-9-]+)\/([a-z0-9-]+)\/?/i);
    if (urlMatch) {
      const category = urlMatch[1].toLowerCase();
      const id = urlMatch[2].toLowerCase();
      const inlinePriority = line.match(/\b(Required|Recommended|Optional|Avoid)\b/i);
      topics.set(id, {
        id,
        category,
        priority: (inlinePriority ? inlinePriority[1].toLowerCase() : currentPriority) || "",
      });
    }
  }

  return Array.from(topics.values());
}

async function checkUpstream(contract) {
  const mcpUrl = contract.spec.mcp || "https://mcp.specification.website/mcp";
  const result = {
    ok: true,
    upstreamCount: 0,
    added: [],
    removed: [],
    priorityChanged: [],
    recentChanges: "",
    error: null,
  };

  try {
    const allTopics = new Map();

    // Try paginated list_topics first
    for (let page = 1; page <= 10; page++) {
      const text = await callMcpTool(mcpUrl, "list_topics", { page, page_size: 100 });
      const batch = parseTopicsFromMcpText(text);
      if (batch.length === 0) break;
      const prevSize = allTopics.size;
      for (const topic of batch) {
        allTopics.set(topic.id, topic);
      }
      if (batch.length < 100 || allTopics.size === prevSize) break;
    }

    // Fallback to get_checklist if list_topics format wasn't recognized
    if (allTopics.size === 0) {
      const checklistText = await callMcpTool(mcpUrl, "get_checklist", {});
      for (const topic of parseTopicsFromMcpText(checklistText)) {
        allTopics.set(topic.id, topic);
      }
    }

    result.upstreamCount = allTopics.size;

    if (allTopics.size === 0) throw new Error("Upstream returned no parseable topics");
    if (allTopics.size > 0) {
      for (const [id, topic] of allTopics) {
        const local = contract.items[id];
        if (!local) {
          result.added.push(topic);
        } else if (topic.priority && local.priority !== topic.priority) {
          result.priorityChanged.push({
            id,
            was: local.priority,
            now: topic.priority,
          });
        }
      }

      for (const id of Object.keys(contract.items)) {
        if (!allTopics.has(id)) {
          result.removed.push(id);
        }
      }
    }

    // Fetch upstream changelog since last known update
    if (contract.spec.upstream_updated) {
      try {
        const changesText = await callMcpTool(mcpUrl, "get_changes", {
          since: contract.spec.upstream_updated,
          limit: 20,
        });
        result.recentChanges = changesText.trim();
      } catch {
        // Non-fatal if get_changes isn't available
      }
    }
  } catch (err) {
    result.ok = false;
    result.error = err.message;
  }

  return result;
}

// ---------------------------------------------------------------------------
// Deterministic build checks (--build site/dist)
// ---------------------------------------------------------------------------

function walkFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, out);
    } else if (predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

function runBuildChecks(buildDir) {
  if (!fs.existsSync(buildDir)) {
    throw new Error(`Build directory not found: ${buildDir}`);
  }

  const htmlFiles = walkFiles(buildDir, (f) => f.endsWith(".html"));
  if (htmlFiles.length === 0) throw new Error("Build contains no HTML pages");
  const htmlContents = new Map(htmlFiles.map((f) => [path.relative(buildDir, f), fs.readFileSync(f, "utf8")]));
  const cssPath = path.join(buildDir, "assets", "style.css");
  const cssText = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, "utf8") : "";
  const exists = (rel) => fs.existsSync(path.join(buildDir, rel));
  const readIf = (rel) => (exists(rel) ? fs.readFileSync(path.join(buildDir, rel), "utf8") : "");

  const checks = {};
  const record = (id, passed, detail) => {
    checks[id] = { passed, detail };
  };
  const recordNaGuard = (id, stillNa, detail) => {
    checks[id] = { passed: stillNa, detail, naGuard: true };
  };

  // doctype
  const badDoctype = [];
  const badLang = [];
  const badCharset = [];
  const badViewport = [];
  const badTitle = [];
  const emptyDesc = [];
  const missingCanonical = [];
  const missingOgType = [];
  const missingAlt = [];
  const badHeadings = [];
  const emptyLinks = [];
  const badTables = [];
  let hasJsonLd = false;
  let hasBreadcrumb = false;
  let hasSpeculationRules = false;
  const missingColorScheme = [];
  const missingThemeColor = [];
  const missingSkipLinks = [];
  let hasAutoplay = false;
  let hasOverlayScript = false;
  const pagesWithMedia = [];
  const pagesWithMetaRefresh = [];

  for (const [rel, html] of htmlContents) {
    if (!/^\s*<!doctype html>/i.test(html)) badDoctype.push(rel);
    if (!/<html\b[^>]*\blang=["'][a-z]{2,}(?:-[a-z0-9]+)*["']/i.test(html)) badLang.push(rel);
    if (!/<meta\s+charset=["']?utf-8["']?/i.test(html)) badCharset.push(rel);
    if (!/<meta\s+name=["']viewport["'][^>]*width=device-width[^>]*initial-scale=1\b/i.test(html) || /user-scalable\s*=\s*no|maximum-scale\s*=\s*1(\.0)?\b/i.test(html)) {
      badViewport.push(rel);
    }
    if (!/<title>[^<]+<\/title>/i.test(html)) badTitle.push(rel);
    if (!/<meta\s+name=["']description["']\s+content=["'][^"']+["']/i.test(html)) emptyDesc.push(rel);
    if (rel !== "404.html" && !/<link\s+rel=["']canonical["']/i.test(html)) missingCanonical.push(rel);
    if (rel !== "404.html" && !/<meta\s+property=["']og:type["']/i.test(html)) missingOgType.push(rel);
    if (!/<meta\s+name=["']color-scheme["']\s+content=["']light["']/i.test(html)) missingColorScheme.push(rel);
    if (!/<meta\s+name=["']theme-color["']\s+content=["']#[0-9a-f]{6}["']/i.test(html)) missingThemeColor.push(rel);
    if (!/<a\b[^>]*href=["']#main-content["']/i.test(html) || !/<main\b[^>]*id=["']main-content["'][^>]*tabindex=["']-1["']/i.test(html)) missingSkipLinks.push(rel);
    if (/<script\b[^>]*type=["']application\/ld\+json["']/i.test(html)) hasJsonLd = true;
    if (/BreadcrumbList|aria-label=["']breadcrumb["']/i.test(html)) hasBreadcrumb = true;
    if (/<script\b[^>]*type=["']speculationrules["']/i.test(html)) hasSpeculationRules = true;
    if (/<(audio|video)\b[^>]*\bautoplay\b/i.test(html)) hasAutoplay = true;
    if (/accessibe|userway|audioeye|equalweb/i.test(html)) hasOverlayScript = true;
    if (/<(audio|video)\b/i.test(html)) pagesWithMedia.push(rel);
    if (/<meta\b[^>]*http-equiv=["']?refresh["']?/i.test(html)) pagesWithMetaRefresh.push(rel);

    // Images without alt attribute
    for (const img of html.matchAll(/<img\b[^>]*>/gi)) {
      if (!/\balt\s*=/i.test(img[0])) {
        missingAlt.push(rel);
        break;
      }
    }

    // Heading hierarchy (must have exactly 1 non-empty <h1> and no skipped levels)
    const headingMatches = [...html.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)];
    const headings = headingMatches.map((m) => Number(m[1]));
    const h1Matches = headingMatches.filter((m) => Number(m[1]) === 1);
    const h1Count = h1Matches.length;
    const emptyH1 = h1Matches.some((m) => m[2].replace(/<[^>]+>/g, "").trim() === "");
    let skipped = false;
    for (let i = 1; i < headings.length; i++) {
      if (headings[i] - headings[i - 1] > 1) skipped = true;
    }
    if (h1Count !== 1 || emptyH1 || skipped) {
      badHeadings.push(`${rel} (h1=${h1Count}${emptyH1 ? ", empty-h1" : ""}${skipped ? ", skip" : ""})`);
    }

    // Empty links (no text and no aria-label/title and no img with non-empty alt)
    for (const a of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
      const attrs = a[1];
      const inner = a[2];
      const hasLabel = /\b(aria-label|aria-labelledby|title)\s*=\s*["'][^"']+["']/i.test(attrs);
      const textOnly = inner.replace(/<[^>]+>/g, "").trim();
      const hasImgAlt = /<img\b[^>]*\balt=["'][^"']+["']/i.test(inner);
      if (!hasLabel && !textOnly && !hasImgAlt) {
        emptyLinks.push(rel);
        break;
      }
    }

    // Data tables: <th> without scope
    if (/<table\b/i.test(html) && (!/<caption\b/i.test(html) || !/<th\b[^>]*\bscope=/i.test(html))) {
      badTables.push(rel);
    }

  }

  record("doctype", badDoctype.length === 0, badDoctype.length ? `${badDoctype.length} pages missing DOCTYPE` : `${htmlFiles.length} pages ok`);
  record("html-lang", badLang.length === 0, badLang.length ? `${badLang.length} pages missing valid lang: ${badLang.slice(0, 3).join(", ")}` : "All pages have <html lang>");
  record("document-language", badLang.length === 0, badLang.length ? `${badLang.length} pages missing valid <html lang>` : "All pages have <html lang> (inline non-English lang still manual)");
  record("meta-charset", badCharset.length === 0, badCharset.length ? `${badCharset.length} pages missing charset` : "All pages ok");
  record("meta-viewport", badViewport.length === 0, badViewport.length ? `${badViewport.length} pages bad viewport` : "All pages ok");
  record("title", badTitle.length === 0, badTitle.length ? `${badTitle.length} pages missing title` : "All pages ok");
  record("meta-description", emptyDesc.length === 0, emptyDesc.length ? `${emptyDesc.length} pages empty/missing description` : "All pages have description");
  record("canonical-url", missingCanonical.length === 0 && /<link\s+rel=["']canonical["']\s+href=["']https:\/\/spamofthetimes\.com\/["']/i.test(readIf("index.html")), missingCanonical.length ? `${missingCanonical.length} pages missing canonical` : "All indexable pages have canonical");
  record("color-scheme", missingColorScheme.length === 0, `Pages missing explicit light scheme: ${missingColorScheme.join(", ") || "none"}`);
  record("theme-color", missingThemeColor.length === 0, `Pages missing theme color: ${missingThemeColor.join(", ") || "none"}`);
  record("open-graph", missingOgType.length === 0 && /<meta\s+property=["']og:url["']\s+content=["']https:\/\/spamofthetimes\.com\/["']/i.test(readIf("index.html")), missingOgType.length ? `${missingOgType.length} pages missing og:type` : "All pages have og:type");
  record("favicons", exists("assets/favicon.ico") && /rel=["']icon["']/i.test(readIf("index.html")), "Linked favicon.ico");

  const indexHtml = readIf("index.html");
  record("feed-discovery", /application\/atom\+xml/i.test(indexHtml), "Atom feed <link> in index.html");
  const feedXml = readIf("feed.xml");
  record("feed-hygiene", feedXml.includes('rel="self"') && feedXml.includes("<updated>"), "Atom feed structure");
  record("websub", /rel=["']hub["']/i.test(feedXml), "WebSub hub link in feed.xml");
  record("dialog-element", /<dialog\b/i.test(indexHtml), "Native <dialog> element");
  record("meta-robots", !/<meta\s+name=["']robots["'][^>]*noindex/i.test(indexHtml) && /<meta\s+name=["']robots["']\s+content=["']noindex["']/i.test(readIf("404.html")), "Homepage remains indexable; 404 declares noindex");
  record("heading-hierarchy", badHeadings.length === 0, badHeadings.length ? `${badHeadings.length} pages failed (e.g. ${badHeadings.slice(0, 3).join("; ")})` : "All pages valid");
  record("structured-data", hasJsonLd, hasJsonLd ? "JSON-LD found" : "No JSON-LD blocks");
  record("structured-data-for-agents", hasJsonLd, hasJsonLd ? "JSON-LD found" : "No JSON-LD blocks");
  record("breadcrumbs", hasBreadcrumb, hasBreadcrumb ? "Breadcrumbs found" : "No breadcrumbs");
  record("image-alt-text", missingAlt.length === 0, missingAlt.length ? `${missingAlt.length} pages have <img> without alt` : "0 images missing alt");
  record("skip-links", missingSkipLinks.length === 0 && /\.skip-link:focus/.test(cssText), `Pages missing skip link or focusable main target: ${missingSkipLinks.join(", ") || "none"}; focus styling required`);
  record("semantic-html", /<main\b/i.test(indexHtml) && /<footer\b/i.test(indexHtml), "main/footer landmarks (header is optional)");
  record("empty-links-buttons", emptyLinks.length === 0, emptyLinks.length ? `${emptyLinks.length} pages have empty <a> links` : "0 empty links");
  record("autoplay-media", !hasAutoplay, hasAutoplay ? "Autoplay media found" : "No autoplaying media");
  record("accessibility-overlays", !hasOverlayScript, hasOverlayScript ? "Overlay script detected" : "No accessibility overlays");
  record("data-tables", badTables.length === 0, badTables.length ? `${badTables.length} pages have <th> without scope` : "Data tables have caption and scoped headers");
  record("reduced-motion", /prefers-reduced-motion/i.test(cssText), "prefers-reduced-motion in style.css");
  record("scrollbar-gutter", /scrollbar-gutter\s*:\s*stable/i.test(cssText), "scrollbar-gutter: stable in style.css");


  record("form-labels", /<label\b[^>]*for=["']filter_dropdown["']/i.test(indexHtml) && /<select\b[^>]*id=["']filter_dropdown["']/i.test(indexHtml), "Native category select has an associated label");

  const sitemapXml = readIf("sitemap.xml");
  const sitemapUrlCount = (sitemapXml.match(/<loc>/g) || []).length;
  record("xml-sitemaps", sitemapXml.includes("<urlset") && sitemapXml.includes("<loc>"), "sitemap.xml present");
  record("image-sitemaps", /image:image/i.test(sitemapXml), "image:image in sitemap.xml");
  recordNaGuard("sitemap-index", sitemapUrlCount < 50000, sitemapUrlCount >= 50000 ? `${sitemapUrlCount} URLs in sitemap.xml (needs sitemap index)` : `${sitemapUrlCount} URLs (<50,000)`);
  recordNaGuard("captions-and-transcripts", pagesWithMedia.length === 0, pagesWithMedia.length ? `<audio>/<video> found in ${pagesWithMedia.slice(0, 3).join(", ")}` : "0 <audio>/<video> elements");
  recordNaGuard("time-limits", pagesWithMetaRefresh.length === 0, pagesWithMetaRefresh.length ? `<meta http-equiv=refresh> found in ${pagesWithMetaRefresh.slice(0, 3).join(", ")}` : "0 meta-refresh timers");
  const cssGzipBytes = cssText ? zlib.gzipSync(cssText).length : 0;
  recordNaGuard("critical-css", cssGzipBytes <= 14336, `style.css gzip=${cssGzipBytes} bytes (limit 14336)`);
  recordNaGuard("scroll-driven-animations", !/animation-timeline\s*:/i.test(cssText), "No animation-timeline rules in style.css");

  const missingCspHashes = [];
  const pagesWithEventHandlers = [];
  const headersTxt = readIf("_headers");
  const globalHeaders = headersTxt.match(/^\/\*\s*\n((?:[ \t]+[^\n]*\n?)*)/m)?.[1] || "";
  record("x-content-type-options", /^\s*X-Content-Type-Options:\s*nosniff\s*$/im.test(globalHeaders), "Global static assets nosniff policy");
  record("referrer-policy", /^\s*Referrer-Policy:\s*strict-origin-when-cross-origin\s*$/im.test(globalHeaders), "Global static assets referrer policy");
  record("permissions-policy", ["camera", "microphone", "geolocation", "payment", "usb"].every(feature => globalHeaders.includes(`${feature}=()`)), "Global static assets policy disables five unused browser capabilities");
  const cspHeaderLines = [...headersTxt.matchAll(/^\s*Content-Security-Policy:\s*(.+)$/gm)].map((m) => m[1]);
  const cspDefaultLine = cspHeaderLines[0] || "";
  for (const [rel, html] of htmlContents) {
    const activeCsp = cspDefaultLine;
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (!/\bsrc=/i.test(m[1]) && m[2].trim()) {
        if (/type=["']speculationrules["']/i.test(m[1]) && activeCsp.includes("'inline-speculation-rules'")) {
          continue;
        }
        if (/type=["']application\/ld\+json["']/i.test(m[1])) {
          continue;
        }
        const hash = `'sha256-${crypto.createHash("sha256").update(m[2], "utf8").digest("base64")}'`;
        if (!activeCsp.includes(hash) && !missingCspHashes.includes(hash)) {
          missingCspHashes.push(`${hash} (${rel})`);
        }
      }
    }
    if (/\son[a-z]+=["']/i.test(html)) {
      pagesWithEventHandlers.push(rel);
    }
  }
  record(
    "content-security-policy",
    /default-src/i.test(cspDefaultLine) && /script-src/i.test(cspDefaultLine) && missingCspHashes.length === 0 && pagesWithEventHandlers.length === 0,
    missingCspHashes.length
      ? `Unlisted inline script hashes: ${missingCspHashes.slice(0, 3).join(", ")}`
      : pagesWithEventHandlers.length
        ? `Inline event handlers in: ${pagesWithEventHandlers.slice(0, 3).join(", ")}`
        : "Strict CSP in _headers covers all inline script hashes (0 inline event handlers)"
  );

  record("gpc-json", exists(".well-known/gpc.json"), "/.well-known/gpc.json");
  record("api-catalog", exists(".well-known/api-catalog"), "/.well-known/api-catalog");
  record("traffic-advice", exists(".well-known/traffic-advice"), "/.well-known/traffic-advice");
  record("llms-txt", exists("llms.txt"), "/llms.txt");
  record("llms-full-txt", exists("llms-full.txt"), "/llms-full.txt");
  record("search-for-agents", exists(".well-known/search"), "/.well-known/search");
  record("agent-skills-discovery", exists(".well-known/agent-skills/index.json") || exists(".well-known/skills.json"), "Agent skills index");
  record("schemamap", exists("schemamap.xml"), "/schemamap.xml");
  let validData = false;
  try {
    const messages = JSON.parse(readIf("messages.json"));
    const chart = JSON.parse(readIf("chart.json"));
    validData = ["spam", "ads", "gov"].every(key => Array.isArray(messages[key])) && Array.isArray(chart.figure.data);
  } catch {}
  record("machine-readable-formats", validData && exists("sitemap.xml"), "Valid messages.json, chart.json and sitemap.xml");
  record("preload-prefetch-preconnect", /rel=["']preconnect["']/i.test(indexHtml) && /rel=["']preload["']/i.test(indexHtml), "preconnect + preload in <head>");
  record("resource-hints", /rel=["']preconnect["']/i.test(indexHtml) && /rel=["']preload["']/i.test(indexHtml), "resource hints in <head>");
  record("speculation-rules", hasSpeculationRules, "speculationrules script");
  record("privacy-policy", exists("privacy-policy.html") || exists("privacy-policy/index.html"), "/privacy-policy page");
  record("offline-support", exists("sw.js"), "/sw.js present");
  record("pwa-manifest", exists("assets/img/favicon/site.webmanifest"), "site.webmanifest present");

  return checks;
}

// ---------------------------------------------------------------------------
// Live HTTP checks (--live https://spamofthetimes.com)
// ---------------------------------------------------------------------------

async function runLiveChecks(siteUrl) {
  const fetch = (url, options = {}) => globalThis.fetch(url, { ...options, signal: AbortSignal.timeout(20000) });
  const base = siteUrl.replace(/\/$/, "");
  const checks = {};
  const record = (id, passed, detail) => {
    checks[id] = { passed, detail };
  };
  const recordNaGuard = (id, stillNa, detail) => {
    checks[id] = { passed: stillNa, detail, naGuard: true };
  };

  // Main page HTTPS
  const homeRes = await fetch(`${base}/`, {
    headers: { "Accept-Encoding": "br, gzip" },
  });
  const h = homeRes.headers;

  record("https-tls", homeRes.ok && homeRes.url.startsWith("https://"), `HTTP ${homeRes.status} over HTTPS`);

  const hsts = h.get("strict-transport-security") || "";
  record("hsts", /max-age=\d{7,}/i.test(hsts), hsts || "Missing");

  const xcto = h.get("x-content-type-options") || "";
  record("x-content-type-options", xcto.toLowerCase() === "nosniff", xcto || "Missing");

  const xfo = h.get("x-frame-options") || "";
  const csp = h.get("content-security-policy") || "";
  record("frame-ancestors", /frame-ancestors\s+'none'/i.test(csp) || /deny/i.test(xfo), `CSP: ${csp || "none"} | XFO: ${xfo || "none"}`);
  const homeHtml = await homeRes.text();
  record("mixed-content", !/(?:src|href)=["']http:\/\//i.test(homeHtml), "Homepage has no HTTP resource URLs; CSS and dynamic dependencies require manual review");
  record("content-security-policy", /default-src/i.test(csp) && /script-src/i.test(csp), csp || "Missing full CSP directives");
  record("trusted-types", /require-trusted-types-for/i.test(csp), csp.includes("trusted-types") ? "Present" : "Missing");

  const coop = h.get("cross-origin-opener-policy") || "";
  const coep = h.get("cross-origin-embedder-policy") || "";
  record("cross-origin-isolation", coop === "same-origin" && /^(require-corp|credentialless)$/.test(coep), `COOP=${coop || "none"}; COEP=${coep || "none"}`);

  const refPol = h.get("referrer-policy") || "";
  record("referrer-policy", refPol.length > 0, refPol || "Missing");

  const permPol = h.get("permissions-policy") || "";
  record("permissions-policy", permPol.length > 0, permPol || "Missing");

  const xxss = h.get("x-xss-protection");
  record("x-xss-protection", !xxss, xxss ? `Sent: ${xxss}` : "Not sent");

  const linkHdr = h.get("link") || "";
  record("link-headers", linkHdr.length > 0, linkHdr || "No Link header");
  // A final Link header cannot establish whether a 103 Early Hints response was sent.

  const tdmRes = (h.get("tdm-reservation") || "").trim();
  record("tdmrep", tdmRes === "0" || tdmRes === "1", tdmRes ? `tdm-reservation: ${tdmRes}` : "Missing tdm-reservation header");

  const vary = h.get("vary") || "";
  record("vary", /accept-encoding/i.test(vary), vary || "Missing Vary");

  const etag = h.get("etag") || "";
  const dataResponse = await fetch(`${base}/messages.json`, { method: "HEAD" });
  const dataEtag = dataResponse.headers.get("etag");
  const conditional = dataEtag ? await fetch(`${base}/messages.json`, { headers: { "If-None-Match": dataEtag } }) : null;
  record("conditional-requests", conditional?.status === 304, `Homepage ETag=${etag || "none"}; JSON ETag=${dataEtag || "none"}; JSON conditional HTTP ${conditional?.status || "not tested"}`);

  const enc = h.get("content-encoding") || "";
  record("compression", /(br|gzip|zstd)/i.test(enc), enc || "Uncompressed");

  const altSvc = h.get("alt-svc") || "";
  record("http3", /h3=/i.test(altSvc), altSvc || "No h3 in alt-svc");

  const homeCC = h.get("cache-control") || "";
  // bfcache needs a real browser back/forward navigation test, not just Cache-Control.

  // HTTP -> HTTPS redirect
  const httpUrl = base.replace(/^https:/, "http:") + "/";
  const redirRes = await fetch(httpUrl, { redirect: "manual" });
  const loc = redirRes.headers.get("location") || "";
  record("redirects", (redirRes.status === 301 || redirRes.status === 308) && loc.startsWith("https://"), `HTTP ${redirRes.status} -> ${loc}`);

  // 404 check
  const notFoundRes = await fetch(`${base}/nonexistent-spec-check-404`);
  record("soft-404", notFoundRes.status === 404, `HTTP ${notFoundRes.status}`);
  record("error-pages", notFoundRes.status === 404, `HTTP ${notFoundRes.status}`);

  // robots.txt (Cloudflare Managed robots.txt at edge)
  const robotsRes = await fetch(`${base}/robots.txt`);
  const robotsTxt = robotsRes.ok ? await robotsRes.text() : "";
  record("robots-txt", robotsRes.status === 200 && /Sitemap:/i.test(robotsTxt), robotsRes.ok ? "Checked live robots.txt" : `HTTP ${robotsRes.status}`);
  record("robots-for-ai-crawlers", robotsRes.status === 200 && /(GPTBot|ClaudeBot|CCBot)/i.test(robotsTxt), "Live robots.txt declares named AI crawler rules; full policy meaning is manually audited");
  record("content-signals", robotsRes.status === 200 && /Content-Signal:/i.test(robotsTxt), "Content-Signal in live robots.txt");

  // security.txt
  const secRes = await fetch(`${base}/.well-known/security.txt`);
  const secText = secRes.ok ? await secRes.text() : "";
  record("well-known-overview", secRes.status === 200, `/.well-known/security.txt -> HTTP ${secRes.status}`);
  const expMatch = secText.match(/^Expires:\s*(.+)$/im);
  const hasCanonical = /^Canonical:\s*https:\/\//im.test(secText);
  let validExpiry = false;
  if (expMatch) {
    const expDate = Date.parse(expMatch[1].trim());
    const now = Date.now();
    const oneYearMs = 366 * 24 * 60 * 60 * 1000;
    validExpiry = !Number.isNaN(expDate) && expDate > now && expDate - now <= oneYearMs;
  }
  record("security-txt", secRes.status === 200 && validExpiry && hasCanonical, `HTTP ${secRes.status}, validExpiry=${validExpiry}, canonical=${hasCanonical}`);

  // The site has neither tag search, a service worker nor a separate content CDN.
  const assetRes = await fetch(`${base}/assets/plotly.min.js`, { method: "HEAD" });
  const assetCC = assetRes.headers.get("cache-control") || "";
  record("cache-control", /(?:max-age|no-cache|no-store)/i.test(homeCC) && /max-age=\d+/i.test(assetCC), `HTML="${homeCC}"; Plotly="${assetCC}"`);
  const www = new URL(base);
  www.hostname = `www.${www.hostname}`;
  www.pathname = "/spec-redirect-check";
  www.search = "?audit=1";
  const wwwRes = await fetch(www, { redirect: "manual" });
  const expected = `${base}/spec-redirect-check?audit=1`;
  checks.redirects.passed &&= [301, 308].includes(wwwRes.status) && wwwRes.headers.get("location") === expected;
  checks.redirects.detail += `; www HTTP ${wwwRes.status} -> ${wwwRes.headers.get("location")}`;

  return checks;
}

// ---------------------------------------------------------------------------
// Reporting & main
// ---------------------------------------------------------------------------

function summarizeContract(contract) {
  const counts = { pass: 0, partial: 0, fail: 0, na: 0, wontfix: 0, external: 0 };
  const byPriority = {};
  for (const item of Object.values(contract.items)) {
    counts[item.status] = (counts[item.status] || 0) + 1;
    byPriority[item.priority] ||= { pass: 0, partial: 0, fail: 0, na: 0, wontfix: 0, external: 0 };
    byPriority[item.priority][item.status]++;
  }
  return { total: Object.keys(contract.items).length, counts, byPriority };
}

function renderMarkdown(contract, summary) {
  const icon = { pass: "✅", partial: "🟡", fail: "❌", na: "➖", wontfix: "🚫", external: "🔌" };
  const prioOrder = { required: 0, avoid: 1, recommended: 2, optional: 3 };
  const statusOrder = { fail: 0, partial: 1, pass: 2, wontfix: 3, external: 4, na: 5 };
  const byCat = {};
  for (const [id, item] of Object.entries(contract.items)) {
    (byCat[item.category] ||= []).push({ id, ...item });
  }
  const c = summary.counts;
  const lines = [
    `# ${contract.spec.site_url.replace(/^https?:\/\//, "")} — Specification Checklist`,
    ``,
    `Generated from \`scripts/spec-audit.json\` (spec \`${contract.spec.version}\`, upstream \`${contract.spec.upstream_updated}\`, audited \`${contract.spec.last_audited}\`).`,
    ``,
    `**Total (${summary.total}):** ✅ ${c.pass} pass · 🟡 ${c.partial} partial · ❌ ${c.fail} fail · ➖ ${c.na} na · 🚫 ${c.wontfix} wontfix · 🔌 ${c.external} external`,
    ``,
  ];
  for (const [cat, items] of Object.entries(byCat)) {
    const cc = { pass: 0, partial: 0, fail: 0, na: 0, wontfix: 0, external: 0 };
    for (const i of items) cc[i.status]++;
    const urlCat = cat === "internationalisation" ? "i18n" : cat;
    lines.push(
      `## ${cat} (${items.length}) — ✅ ${cc.pass} · 🟡 ${cc.partial} · ❌ ${cc.fail} · ➖ ${cc.na}${cc.wontfix ? ` · 🚫 ${cc.wontfix}` : ""}${cc.external ? ` · 🔌 ${cc.external}` : ""}`,
      ``,
      `| Status | Priority | Item | Notes |`,
      `|---|---|---|---|`
    );
    items.sort(
      (a, b) =>
        prioOrder[a.priority] - prioOrder[b.priority] ||
        statusOrder[a.status] - statusOrder[b.status] ||
        a.id.localeCompare(b.id)
    );
    for (const it of items) {
      const notes = String(it.notes || "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
      lines.push(`| ${icon[it.status]} \`${it.status}\` | \`${it.priority}\` | [${it.id}](https://specification.website/spec/${urlCat}/${it.id}/) | ${notes} |`);
    }
    lines.push(``);
  }
  return lines.join("\n");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { contract, errors: schemaErrors } = loadContract();

  if (schemaErrors.length > 0) {
    console.error("Contract validation failed:");
    for (const e of schemaErrors) console.error(`  - ${e}`);
    process.exit(1);
  }

  const summary = summarizeContract(contract);
  const report = {
    spec: contract.spec,
    summary,
    upstream: null,
    regressions: [],
    improvements: [],
    checksRun: 0,
    checks: {},
  };

  if (opts.upstream) {
    report.upstream = await checkUpstream(contract);
  }

  const allChecks = {};
  const mergeChecks = (checks, phase) => {
    for (const [id, outcome] of Object.entries(checks)) {
      const previous = allChecks[id];
      const detail = `${phase}: ${outcome.detail}`;
      allChecks[id] = previous
        ? { ...outcome, passed: previous.passed && outcome.passed, detail: `${previous.detail}; ${detail}` }
        : { ...outcome, detail };
    }
  };
  if (opts.build) {
    mergeChecks(runBuildChecks(opts.buildDir), "build");
  }
  if (opts.live) {
    const liveChecks = await runLiveChecks(opts.liveUrl || contract.spec.site_url);
    mergeChecks(liveChecks, "live");
  }

  report.checksRun = Object.keys(allChecks).length;
  report.checks = allChecks;

  for (const [id, outcome] of Object.entries(allChecks)) {
    const entry = contract.items[id];
    if (!entry) continue;
    if (entry.status === "pass" && !outcome.passed) {
      report.regressions.push({ id, priority: entry.priority, detail: outcome.detail });
    } else if (entry.status === "na" && outcome.naGuard && !outcome.passed) {
      report.regressions.push({ id, priority: entry.priority, detail: `No longer ${entry.status}: ${outcome.detail}` });
    } else if (entry.status === "fail" && outcome.passed) {
      report.improvements.push({ id, was: entry.status, priority: entry.priority, detail: outcome.detail });
    }
  }

  if (opts.markdown) {
    console.log(renderMarkdown(contract, summary));
  } else if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const c = summary.counts;
    console.log(`Spec Audit Contract (${contract.spec.version}, upstream ${contract.spec.upstream_updated}, audited ${contract.spec.last_audited})`);
    console.log(`Total: ${summary.total} | pass: ${c.pass} | partial: ${c.partial} | fail: ${c.fail} | na: ${c.na} | wontfix: ${c.wontfix} | external: ${c.external}`);

    if (report.checksRun > 0) {
      console.log(`\nAutomated checks run: ${report.checksRun}`);
      if (report.regressions.length > 0) {
        console.log(`\n❌ Regressions (${report.regressions.length} previously-passing items failed):`);
        for (const r of report.regressions) {
          console.log(`  - ${r.id} [${r.priority}]: ${r.detail}`);
        }
      } else {
        console.log(`✅ 0 regressions across checked passing items.`);
      }

      if (report.improvements.length > 0) {
        console.log(`\n🎉 Improvements (${report.improvements.length} fail/partial items now pass — update scripts/spec-audit.json):`);
        for (const imp of report.improvements) {
          console.log(`  - ${imp.id} [${imp.priority}, was ${imp.was}]: ${imp.detail}`);
        }
      }
    }

    if (report.upstream) {
      console.log(`\nUpstream sync (${contract.spec.mcp}):`);
      if (!report.upstream.ok) {
        console.log(`  ⚠️  Upstream fetch failed: ${report.upstream.error}`);
      } else {
        console.log(`  Upstream topics fetched: ${report.upstream.upstreamCount}`);
        if (report.upstream.added.length > 0) {
          console.log(`  🆕 New upstream items (${report.upstream.added.length}):`);
          for (const t of report.upstream.added) {
            console.log(`     - ${t.id} [${t.priority || "unknown"}] (${t.category || "unknown"})`);
          }
        }
        if (report.upstream.priorityChanged.length > 0) {
          console.log(`  🔄 Priority changes (${report.upstream.priorityChanged.length}):`);
          for (const ch of report.upstream.priorityChanged) {
            console.log(`     - ${ch.id}: ${ch.was} -> ${ch.now}`);
          }
        }
        if (report.upstream.removed.length > 0) {
          console.log(`  🗑️  Removed/renamed upstream (${report.upstream.removed.length}): ${report.upstream.removed.join(", ")}`);
        }
        if (report.upstream.added.length === 0 && report.upstream.priorityChanged.length === 0 && report.upstream.removed.length === 0 && report.upstream.upstreamCount > 0) {
          console.log(`  ✅ Contract matches upstream checklist.`);
        }
      }
    }
  }

  const hasUpstreamDrift =
    report.upstream &&
    report.upstream.ok &&
    (report.upstream.added.length > 0 || report.upstream.priorityChanged.length > 0 || report.upstream.removed.length > 0);

  if (report.regressions.length > 0 || hasUpstreamDrift || (report.upstream && !report.upstream.ok)) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
