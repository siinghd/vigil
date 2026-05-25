import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { cors } from "hono/cors";
import { Database } from "bun:sqlite";
import { diffLines } from "diff";
import * as cheerio from "cheerio";
import { randomBytes } from "crypto";

// ─── Database Setup ──────────────────────────────────────────────
const db = new Database("/home/deploy/vigil/vigil.db");
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS pages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token TEXT UNIQUE NOT NULL,
    url TEXT NOT NULL,
    name TEXT,
    check_interval INTEGER DEFAULT 3600,
    last_checked_at TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    is_active INTEGER DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    page_id INTEGER NOT NULL,
    content_hash TEXT NOT NULL,
    text_content TEXT NOT NULL,
    captured_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS diffs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token TEXT UNIQUE NOT NULL,
    page_id INTEGER NOT NULL,
    old_snapshot_id INTEGER NOT NULL,
    new_snapshot_id INTEGER NOT NULL,
    diff_data TEXT NOT NULL,
    changes_count INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE,
    FOREIGN KEY (old_snapshot_id) REFERENCES snapshots(id),
    FOREIGN KEY (new_snapshot_id) REFERENCES snapshots(id)
  );

  CREATE INDEX IF NOT EXISTS idx_pages_token ON pages(token);
  CREATE INDEX IF NOT EXISTS idx_snapshots_page ON snapshots(page_id);
  CREATE INDEX IF NOT EXISTS idx_diffs_page ON diffs(page_id);
  CREATE INDEX IF NOT EXISTS idx_diffs_token ON diffs(token);
`);

// ─── Helpers ─────────────────────────────────────────────────────
function genToken(len = 12) {
  return randomBytes(len).toString("base64url").slice(0, len);
}

function extractText(html) {
  const $ = cheerio.load(html);
  $("script, style, noscript, svg, path, meta, link, head").remove();

  // Get visible text with line structure preserved
  const lines = [];
  $("body")
    .find("h1, h2, h3, h4, h5, h6, p, li, td, th, div, span, a, label, blockquote, pre, code, dt, dd")
    .each((_, el) => {
      const text = $(el).text().trim();
      if (text && text.length > 0) {
        lines.push(text);
      }
    });

  // Deduplicate consecutive identical lines
  const deduped = [];
  for (const line of lines) {
    if (deduped.length === 0 || deduped[deduped.length - 1] !== line) {
      deduped.push(line);
    }
  }

  return deduped.join("\n");
}

function hashContent(text) {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(text);
  return hasher.digest("hex");
}

async function fetchPage(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (compatible; Vigil/1.0; +https://vigil.hsingh.app)",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.5",
      },
      redirect: "follow",
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${res.statusText}`);
    }

    const html = await res.text();
    const text = extractText(html);

    if (!text || text.trim().length < 10) {
      throw new Error("Could not extract meaningful text from this page");
    }

    return { html, text };
  } finally {
    clearTimeout(timeout);
  }
}

function computeDiff(oldText, newText) {
  const changes = diffLines(oldText, newText);
  let additions = 0;
  let removals = 0;

  const parts = changes.map((part) => {
    if (part.added) additions += part.count || 0;
    if (part.removed) removals += part.count || 0;
    return {
      value: part.value,
      added: !!part.added,
      removed: !!part.removed,
    };
  });

  return { parts, additions, removals, total: additions + removals };
}

// ─── Rate limiting (simple in-memory) ───────────────────────────
const rateLimits = new Map();

function rateLimit(ip, maxRequests = 20, windowMs = 60000) {
  const now = Date.now();
  const record = rateLimits.get(ip);

  if (!record || now - record.start > windowMs) {
    rateLimits.set(ip, { start: now, count: 1 });
    return true;
  }

  record.count++;
  if (record.count > maxRequests) return false;
  return true;
}

// Clean up old rate limit entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [ip, record] of rateLimits) {
    if (now - record.start > 120000) rateLimits.delete(ip);
  }
}, 300000);

// ─── App Setup ───────────────────────────────────────────────────
const app = new Hono();
app.use("*", cors());

// ─── API Routes ──────────────────────────────────────────────────

// Track a new URL
app.post("/api/track", async (c) => {
  const ip = c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "unknown";
  if (!rateLimit(ip, 10, 60000)) {
    return c.json({ error: "Too many requests. Please wait a moment." }, 429);
  }

  const body = await c.req.json();
  let { url, name } = body;

  if (!url) return c.json({ error: "URL is required" }, 400);

  // Normalize URL
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    url = "https://" + url;
  }

  try {
    new URL(url);
  } catch {
    return c.json({ error: "Invalid URL" }, 400);
  }

  // Check if already tracking (limit per IP)
  const existing = db
    .query("SELECT COUNT(*) as count FROM pages WHERE is_active = 1")
    .get();
  if (existing.count >= 500) {
    return c.json({ error: "Service at capacity. Please try again later." }, 503);
  }

  try {
    const { text } = await fetchPage(url);
    const token = genToken();
    const hash = hashContent(text);

    db.query(
      "INSERT INTO pages (token, url, name, last_checked_at) VALUES (?, ?, ?, datetime('now'))"
    ).run(token, url, name || null);

    const page = db.query("SELECT id FROM pages WHERE token = ?").get(token);

    db.query(
      "INSERT INTO snapshots (page_id, content_hash, text_content) VALUES (?, ?, ?)"
    ).run(page.id, hash, text);

    return c.json({
      success: true,
      token,
      url,
      dashboard: `/dashboard/${token}`,
      message: "Tracking started! Bookmark your dashboard URL.",
    });
  } catch (err) {
    return c.json({ error: `Failed to fetch page: ${err.message}` }, 422);
  }
});

// Compare two URLs instantly
app.post("/api/compare", async (c) => {
  const ip = c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "unknown";
  if (!rateLimit(ip, 10, 60000)) {
    return c.json({ error: "Too many requests. Please wait a moment." }, 429);
  }

  const body = await c.req.json();
  let { url1, url2 } = body;

  if (!url1 || !url2) {
    return c.json({ error: "Both URLs are required" }, 400);
  }

  // Normalize
  if (!url1.startsWith("http://") && !url1.startsWith("https://"))
    url1 = "https://" + url1;
  if (!url2.startsWith("http://") && !url2.startsWith("https://"))
    url2 = "https://" + url2;

  try {
    const [page1, page2] = await Promise.all([fetchPage(url1), fetchPage(url2)]);
    const diff = computeDiff(page1.text, page2.text);

    return c.json({
      success: true,
      url1,
      url2,
      diff: diff.parts,
      stats: {
        additions: diff.additions,
        removals: diff.removals,
        total: diff.total,
      },
    });
  } catch (err) {
    return c.json({ error: `Failed to compare: ${err.message}` }, 422);
  }
});

// Get tracking dashboard data
app.get("/api/track/:token", (c) => {
  const { token } = c.req.param();
  const page = db
    .query("SELECT * FROM pages WHERE token = ? AND is_active = 1")
    .get(token);

  if (!page) return c.json({ error: "Not found" }, 404);

  const snapshots = db
    .query(
      "SELECT id, content_hash, captured_at FROM snapshots WHERE page_id = ? ORDER BY captured_at DESC LIMIT 50"
    )
    .all(page.id);

  const diffs = db
    .query(
      "SELECT d.token, d.changes_count, d.created_at FROM diffs d WHERE d.page_id = ? ORDER BY d.created_at DESC LIMIT 50"
    )
    .all(page.id);

  return c.json({
    url: page.url,
    name: page.name,
    created_at: page.created_at,
    last_checked_at: page.last_checked_at,
    check_interval: page.check_interval,
    snapshots_count: snapshots.length,
    snapshots,
    diffs,
  });
});

// Get a specific diff
app.get("/api/diff/:token", (c) => {
  const { token } = c.req.param();
  const diff = db
    .query(
      `SELECT d.*, p.url, p.name,
              s1.text_content as old_text, s1.captured_at as old_captured_at,
              s2.text_content as new_text, s2.captured_at as new_captured_at
       FROM diffs d
       JOIN pages p ON d.page_id = p.id
       JOIN snapshots s1 ON d.old_snapshot_id = s1.id
       JOIN snapshots s2 ON d.new_snapshot_id = s2.id
       WHERE d.token = ?`
    )
    .get(token);

  if (!diff) return c.json({ error: "Diff not found" }, 404);

  return c.json({
    url: diff.url,
    name: diff.name,
    diff_data: JSON.parse(diff.diff_data),
    changes_count: diff.changes_count,
    old_captured_at: diff.old_captured_at,
    new_captured_at: diff.new_captured_at,
    created_at: diff.created_at,
  });
});

// Manually trigger a check
app.post("/api/check/:token", async (c) => {
  const ip = c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || "unknown";
  if (!rateLimit(ip, 5, 60000)) {
    return c.json({ error: "Too many requests. Please wait a moment." }, 429);
  }

  const { token } = c.req.param();
  const page = db
    .query("SELECT * FROM pages WHERE token = ? AND is_active = 1")
    .get(token);

  if (!page) return c.json({ error: "Not found" }, 404);

  try {
    const { text } = await fetchPage(page.url);
    const hash = hashContent(text);

    const lastSnapshot = db
      .query(
        "SELECT * FROM snapshots WHERE page_id = ? ORDER BY captured_at DESC LIMIT 1"
      )
      .get(page.id);

    if (lastSnapshot && lastSnapshot.content_hash === hash) {
      db.query(
        "UPDATE pages SET last_checked_at = datetime('now') WHERE id = ?"
      ).run(page.id);
      return c.json({ changed: false, message: "No changes detected" });
    }

    // Store new snapshot
    db.query(
      "INSERT INTO snapshots (page_id, content_hash, text_content) VALUES (?, ?, ?)"
    ).run(page.id, hash, text);

    const newSnapshot = db
      .query(
        "SELECT * FROM snapshots WHERE page_id = ? ORDER BY captured_at DESC LIMIT 1"
      )
      .get(page.id);

    // Compute and store diff
    if (lastSnapshot) {
      const diff = computeDiff(lastSnapshot.text_content, text);
      const diffToken = genToken();

      db.query(
        `INSERT INTO diffs (token, page_id, old_snapshot_id, new_snapshot_id, diff_data, changes_count)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(
        diffToken,
        page.id,
        lastSnapshot.id,
        newSnapshot.id,
        JSON.stringify(diff.parts),
        diff.total
      );

      db.query(
        "UPDATE pages SET last_checked_at = datetime('now') WHERE id = ?"
      ).run(page.id);

      return c.json({
        changed: true,
        diff_token: diffToken,
        stats: {
          additions: diff.additions,
          removals: diff.removals,
          total: diff.total,
        },
      });
    }

    db.query(
      "UPDATE pages SET last_checked_at = datetime('now') WHERE id = ?"
    ).run(page.id);

    return c.json({ changed: true, message: "First snapshot updated" });
  } catch (err) {
    return c.json({ error: `Check failed: ${err.message}` }, 422);
  }
});

// Delete tracking
app.delete("/api/track/:token", (c) => {
  const { token } = c.req.param();
  db.query("UPDATE pages SET is_active = 0 WHERE token = ?").run(token);
  return c.json({ success: true });
});

// Get recent public diffs (trending changes)
app.get("/api/feed", (c) => {
  const feed = db
    .query(
      `SELECT d.token, d.changes_count, d.created_at, p.url, p.name
       FROM diffs d
       JOIN pages p ON d.page_id = p.id
       WHERE p.is_active = 1
       ORDER BY d.created_at DESC
       LIMIT 20`
    )
    .all();

  return c.json({ feed });
});

// Stats
app.get("/api/stats", (c) => {
  const pages = db
    .query("SELECT COUNT(*) as count FROM pages WHERE is_active = 1")
    .get();
  const snapshots = db.query("SELECT COUNT(*) as count FROM snapshots").get();
  const diffs = db.query("SELECT COUNT(*) as count FROM diffs").get();

  return c.json({
    tracked_pages: pages.count,
    snapshots_taken: snapshots.count,
    changes_detected: diffs.count,
  });
});

// ─── Static Files ────────────────────────────────────────────────
app.use("/*", serveStatic({ root: "./public" }));
app.get("/dashboard/*", serveStatic({ path: "./public/index.html" }));
app.get("/diff/*", serveStatic({ path: "./public/index.html" }));

// ─── Background Worker ──────────────────────────────────────────
async function checkAllPages() {
  const pages = db
    .query(
      `SELECT * FROM pages
       WHERE is_active = 1
       AND (last_checked_at IS NULL
            OR datetime(last_checked_at, '+' || check_interval || ' seconds') < datetime('now'))
       ORDER BY last_checked_at ASC
       LIMIT 10`
    )
    .all();

  for (const page of pages) {
    try {
      const { text } = await fetchPage(page.url);
      const hash = hashContent(text);

      const lastSnapshot = db
        .query(
          "SELECT * FROM snapshots WHERE page_id = ? ORDER BY captured_at DESC LIMIT 1"
        )
        .get(page.id);

      if (lastSnapshot && lastSnapshot.content_hash === hash) {
        db.query(
          "UPDATE pages SET last_checked_at = datetime('now') WHERE id = ?"
        ).run(page.id);
        continue;
      }

      db.query(
        "INSERT INTO snapshots (page_id, content_hash, text_content) VALUES (?, ?, ?)"
      ).run(page.id, hash, text);

      const newSnapshot = db
        .query(
          "SELECT * FROM snapshots WHERE page_id = ? ORDER BY captured_at DESC LIMIT 1"
        )
        .get(page.id);

      if (lastSnapshot) {
        const diff = computeDiff(lastSnapshot.text_content, text);
        const diffToken = genToken();

        db.query(
          `INSERT INTO diffs (token, page_id, old_snapshot_id, new_snapshot_id, diff_data, changes_count)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(
          diffToken,
          page.id,
          lastSnapshot.id,
          newSnapshot.id,
          JSON.stringify(diff.parts),
          diff.total
        );
      }

      db.query(
        "UPDATE pages SET last_checked_at = datetime('now') WHERE id = ?"
      ).run(page.id);

      console.log(`[Vigil] Change detected on ${page.url}`);
    } catch (err) {
      console.error(`[Vigil] Error checking ${page.url}: ${err.message}`);
      db.query(
        "UPDATE pages SET last_checked_at = datetime('now') WHERE id = ?"
      ).run(page.id);
    }
  }
}

// Run checks every 5 minutes
setInterval(checkAllPages, 5 * 60 * 1000);

// Initial check after 30 seconds
setTimeout(checkAllPages, 30000);

// ─── Start Server ────────────────────────────────────────────────
const PORT = 3400;

export default {
  port: PORT,
  fetch: app.fetch,
};

console.log(`[Vigil] Server running on http://localhost:${PORT}`);
