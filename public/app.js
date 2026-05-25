// ─── Vigil Frontend ──────────────────────────────────────────
const API = "";

// ─── Tab Switching ──────────────────────────────────────────
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".tab-content").forEach((c) => c.classList.remove("active"));
    tab.classList.add("active");
    document.getElementById(`tab-${tab.dataset.tab}`).classList.add("active");
  });
});

// ─── Navigation / Routing ───────────────────────────────────
function navigateTo(view, param) {
  document.querySelectorAll("#main-content > div").forEach((v) => (v.style.display = "none"));

  if (view === "home") {
    document.getElementById("view-home").style.display = "block";
    window.history.pushState({}, "", "/");
  } else if (view === "dashboard") {
    document.getElementById("view-dashboard").style.display = "block";
    loadDashboard(param);
    window.history.pushState({}, "", `/dashboard/${param}`);
  } else if (view === "diff") {
    document.getElementById("view-diff").style.display = "block";
    loadDiff(param);
    window.history.pushState({}, "", `/diff/${param}`);
  } else if (view === "feed") {
    document.getElementById("view-feed").style.display = "block";
    loadFeed();
    window.history.pushState({}, "", "/#feed");
  }

  window.scrollTo({ top: 0 });
}

// Handle browser back/forward
window.addEventListener("popstate", () => handleRoute());

function handleRoute() {
  const path = window.location.pathname;

  if (path.startsWith("/dashboard/")) {
    const token = path.split("/dashboard/")[1];
    navigateTo("dashboard", token);
  } else if (path.startsWith("/diff/")) {
    const token = path.split("/diff/")[1];
    navigateTo("diff", token);
  } else {
    navigateTo("home");
  }
}

// ─── Compare ────────────────────────────────────────────────
async function doCompare() {
  const url1 = document.getElementById("url1").value.trim();
  const url2 = document.getElementById("url2").value.trim();

  if (!url1 || !url2) {
    showError("Please enter both URLs");
    return;
  }

  const btn = document.getElementById("btn-compare");
  setLoading(btn, true);

  try {
    const res = await fetch(`${API}/api/compare`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url1, url2 }),
    });

    const data = await res.json();

    if (!res.ok) {
      showError(data.error || "Comparison failed");
      return;
    }

    showCompareResults(data);
  } catch (err) {
    showError("Network error. Please try again.");
  } finally {
    setLoading(btn, false);
  }
}

function showCompareResults(data) {
  const area = document.getElementById("results-area");
  area.style.display = "block";

  const hasChanges = data.stats.total > 0;

  let html = `<div class="animate-in">`;
  html += `<div class="result-header">
    <h3>${hasChanges ? "Differences found" : "Pages are identical"}</h3>
    <div class="result-stats">
      <span class="stat stat-add">+${data.stats.additions} added</span>
      <span class="stat stat-rem">-${data.stats.removals} removed</span>
    </div>
  </div>`;

  if (hasChanges) {
    html += `<div class="diff-block">`;
    for (const part of data.diff) {
      const lines = part.value.split("\n").filter((l) => l.length > 0);
      for (const line of lines) {
        if (part.added) {
          html += `<div class="diff-line diff-line-add">+ ${escapeHtml(line)}</div>`;
        } else if (part.removed) {
          html += `<div class="diff-line diff-line-rem">- ${escapeHtml(line)}</div>`;
        } else {
          html += `<div class="diff-line diff-line-ctx">  ${escapeHtml(line)}</div>`;
        }
      }
    }
    html += `</div>`;
  }

  html += `</div>`;
  area.innerHTML = html;

  area.scrollIntoView({ behavior: "smooth", block: "start" });
}

// ─── Track ──────────────────────────────────────────────────
let currentDashToken = null;

async function doTrack() {
  const url = document.getElementById("track-url").value.trim();
  const name = document.getElementById("track-name").value.trim();

  if (!url) {
    showError("Please enter a URL to track");
    return;
  }

  const btn = document.getElementById("btn-track");
  setLoading(btn, true);

  try {
    const res = await fetch(`${API}/api/track`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, name }),
    });

    const data = await res.json();

    if (!res.ok) {
      showError(data.error || "Tracking setup failed");
      return;
    }

    const area = document.getElementById("results-area");
    area.style.display = "block";

    const dashUrl = `${window.location.origin}/dashboard/${data.token}`;
    area.innerHTML = `
      <div class="result-success animate-in">
        <h3>Tracking started!</h3>
        <p>We've taken the first snapshot. You'll be able to see changes here:</p>
        <a href="/dashboard/${data.token}" class="token-link" onclick="navigateTo('dashboard', '${data.token}'); return false;">${dashUrl}</a>
        <p style="margin-top: 12px; font-size: 13px; color: var(--text-dim);">Bookmark this link - it's your private dashboard.</p>
      </div>
    `;

    area.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (err) {
    showError("Network error. Please try again.");
  } finally {
    setLoading(btn, false);
  }
}

// ─── Dashboard ──────────────────────────────────────────────
async function loadDashboard(token) {
  currentDashToken = token;

  try {
    const res = await fetch(`${API}/api/track/${token}`);
    const data = await res.json();

    if (!res.ok) {
      document.getElementById("view-dashboard").innerHTML = `
        <div class="dashboard"><div class="error-message">Page not found or no longer being tracked.</div></div>
      `;
      return;
    }

    // Header
    document.getElementById("dash-url").textContent = data.url;
    document.getElementById("dash-meta").innerHTML = `
      ${data.name ? `<strong>${escapeHtml(data.name)}</strong> · ` : ""}
      Tracking since ${formatDate(data.created_at)} · Last checked ${formatDate(data.last_checked_at)}
    `;

    // Stats
    document.getElementById("dash-stats").innerHTML = `
      <div class="dash-stat-card">
        <div class="dash-stat-label">Snapshots</div>
        <div class="dash-stat-value">${data.snapshots_count}</div>
      </div>
      <div class="dash-stat-card">
        <div class="dash-stat-label">Changes Detected</div>
        <div class="dash-stat-value yellow">${data.diffs.length}</div>
      </div>
      <div class="dash-stat-card">
        <div class="dash-stat-label">Check Interval</div>
        <div class="dash-stat-value">${formatInterval(data.check_interval)}</div>
      </div>
    `;

    // Diffs
    const diffList = document.getElementById("diff-list");
    if (data.diffs.length === 0) {
      diffList.innerHTML = `<div class="empty-state">No changes detected yet. We'll keep watching.</div>`;
    } else {
      diffList.innerHTML = data.diffs
        .map(
          (d) => `
        <div class="diff-item" onclick="navigateTo('diff', '${d.token}')">
          <div class="diff-item-info">
            <span class="diff-item-changes">${d.changes_count} changes</span>
            <span class="diff-item-date">${formatDate(d.created_at)}</span>
          </div>
          <span style="color: var(--text-dim);">→</span>
        </div>
      `
        )
        .join("");
    }

    // Snapshots
    const snapList = document.getElementById("snapshot-list");
    snapList.innerHTML = data.snapshots
      .map(
        (s) => `
      <div class="snapshot-item">
        <span class="snapshot-item-date">${formatDate(s.captured_at)}</span>
        <span class="snapshot-item-hash">${s.content_hash.slice(0, 12)}</span>
      </div>
    `
      )
      .join("");
  } catch (err) {
    document.getElementById("view-dashboard").innerHTML = `
      <div class="dashboard"><div class="error-message">Failed to load dashboard. Please try again.</div></div>
    `;
  }
}

async function doManualCheck() {
  if (!currentDashToken) return;

  const btn = document.getElementById("check-btn-text");
  btn.textContent = "Checking...";

  try {
    const res = await fetch(`${API}/api/check/${currentDashToken}`, {
      method: "POST",
    });
    const data = await res.json();

    if (data.changed) {
      btn.textContent = "Change found!";
      setTimeout(() => {
        loadDashboard(currentDashToken);
        btn.textContent = "Check Now";
      }, 1500);
    } else {
      btn.textContent = "No changes";
      setTimeout(() => {
        btn.textContent = "Check Now";
      }, 2000);
    }
  } catch (err) {
    btn.textContent = "Error";
    setTimeout(() => {
      btn.textContent = "Check Now";
    }, 2000);
  }
}

async function doDelete() {
  if (!currentDashToken) return;
  if (!confirm("Stop tracking this page? This cannot be undone.")) return;

  try {
    await fetch(`${API}/api/track/${currentDashToken}`, { method: "DELETE" });
    navigateTo("home");
  } catch (err) {
    alert("Failed to delete. Please try again.");
  }
}

// ─── Diff View ──────────────────────────────────────────────
async function loadDiff(token) {
  try {
    const res = await fetch(`${API}/api/diff/${token}`);
    const data = await res.json();

    if (!res.ok) {
      document.getElementById("diff-content").innerHTML = `<div class="error-message" style="margin:20px;">Diff not found.</div>`;
      return;
    }

    document.getElementById("diff-title").textContent = data.name || data.url;
    document.getElementById("diff-meta").innerHTML = `
      ${escapeHtml(data.url)}<br>
      <span style="color:var(--text-dim)">${formatDate(data.old_captured_at)} → ${formatDate(data.new_captured_at)}</span>
    `;

    let adds = 0,
      rems = 0;
    for (const p of data.diff_data) {
      if (p.added) adds++;
      if (p.removed) rems++;
    }

    document.getElementById("diff-stats-bar").innerHTML = `
      <span class="stat stat-add">+${adds} added</span>
      <span class="stat stat-rem">-${rems} removed</span>
    `;

    let diffHtml = `<div class="diff-block">`;
    for (const part of data.diff_data) {
      const lines = part.value.split("\n").filter((l) => l.length > 0);
      for (const line of lines) {
        if (part.added) {
          diffHtml += `<div class="diff-line diff-line-add">+ ${escapeHtml(line)}</div>`;
        } else if (part.removed) {
          diffHtml += `<div class="diff-line diff-line-rem">- ${escapeHtml(line)}</div>`;
        } else {
          diffHtml += `<div class="diff-line diff-line-ctx">  ${escapeHtml(line)}</div>`;
        }
      }
    }
    diffHtml += `</div>`;

    document.getElementById("diff-content").innerHTML = diffHtml;
  } catch (err) {
    document.getElementById("diff-content").innerHTML = `<div class="error-message" style="margin:20px;">Failed to load diff.</div>`;
  }
}

// ─── Feed ───────────────────────────────────────────────────
async function loadFeed() {
  try {
    const res = await fetch(`${API}/api/feed`);
    const data = await res.json();

    const list = document.getElementById("feed-list");

    if (data.feed.length === 0) {
      list.innerHTML = `<div class="empty-state">No changes detected yet. Start tracking pages to see them here.</div>`;
      return;
    }

    list.innerHTML = data.feed
      .map(
        (item) => `
      <div class="feed-item" onclick="navigateTo('diff', '${item.token}')">
        <div>
          <div class="feed-item-url">${escapeHtml(truncateUrl(item.url))}</div>
          <div style="font-size:12px; color:var(--text-dim); margin-top:4px;">${formatDate(item.created_at)}</div>
        </div>
        <div class="feed-item-meta">
          <span class="diff-item-changes">${item.changes_count} changes</span>
          <span style="color: var(--text-dim);">→</span>
        </div>
      </div>
    `
      )
      .join("");
  } catch (err) {
    document.getElementById("feed-list").innerHTML = `<div class="error-message">Failed to load feed.</div>`;
  }
}

// ─── Helpers ────────────────────────────────────────────────
function setLoading(btn, loading) {
  const text = btn.querySelector(".btn-text");
  const loader = btn.querySelector(".btn-loader");
  if (loading) {
    text.style.display = "none";
    loader.style.display = "inline-flex";
    btn.disabled = true;
  } else {
    text.style.display = "inline";
    loader.style.display = "none";
    btn.disabled = false;
  }
}

function showError(msg) {
  const area = document.getElementById("results-area");
  area.style.display = "block";
  area.innerHTML = `<div class="error-message animate-in">${escapeHtml(msg)}</div>`;
  area.scrollIntoView({ behavior: "smooth", block: "start" });
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

function formatDate(dateStr) {
  if (!dateStr) return "Never";
  const d = new Date(dateStr + "Z");
  const now = new Date();
  const diff = now - d;

  if (diff < 60000) return "Just now";
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  if (diff < 604800000) return `${Math.floor(diff / 86400000)}d ago`;

  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: d.getFullYear() !== now.getFullYear() ? "numeric" : undefined,
  });
}

function formatInterval(seconds) {
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h`;
}

function truncateUrl(url) {
  try {
    const u = new URL(url);
    return u.hostname + (u.pathname.length > 30 ? u.pathname.slice(0, 30) + "..." : u.pathname);
  } catch {
    return url.length > 50 ? url.slice(0, 50) + "..." : url;
  }
}

// ─── Init ───────────────────────────────────────────────────
handleRoute();
