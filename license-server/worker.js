// Cloudflare Worker: per-device approval & revocation server for Overlay Assistant.
// Bindings required:
//   KV Namespace: DEVICES
// Secrets required (`wrangler secret put ...`):
//   LICENSE_PRIVATE_KEY  (PKCS8 Ed25519 base64 from `node scripts/keygen.js`)
//   ADMIN_SECRET         (random hex string from `node scripts/keygen.js`)
// Optional notification secrets:
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
//   DISCORD_WEBHOOK_URL

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store",
    },
  });

const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const fromB64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

function compareVersions(a, b) {
  const pa = String(a || "0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function signDeviceToken(deviceId, privateKeyB64) {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    fromB64(privateKeyB64),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const payload = { deviceId, approvedAt: Date.now() };
  const payloadB64 = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(payloadB64));
  return `${payloadB64}.${b64url(sig)}`;
}

async function notifyOwner(env, url, record) {
  const approveUrl = `${url.origin}/admin/decide?deviceId=${encodeURIComponent(record.deviceId)}&action=approve&secret=${encodeURIComponent(env.ADMIN_SECRET)}`;
  const revokeUrl = `${url.origin}/admin/decide?deviceId=${encodeURIComponent(record.deviceId)}&action=revoke&secret=${encodeURIComponent(env.ADMIN_SECRET)}`;
  const text =
    `🔐 Overlay Assistant Access Request\n` +
    `Name: ${record.name || "(none)"}\n` +
    `PC: ${record.hostname || "unknown"}\n` +
    `Device ID: ${record.deviceId}\n` +
    `Version: ${record.appVersion || "?"}`;

  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: env.TELEGRAM_CHAT_ID,
        text,
        reply_markup: {
          inline_keyboard: [[
            { text: "✅ Approve", callback_data: `approve:${record.deviceId}` },
            { text: "🚫 Deny / Revoke", callback_data: `revoke:${record.deviceId}` },
          ]],
        },
      }),
    }).catch(() => {});
  }

  if (env.DISCORD_WEBHOOK_URL) {
    await fetch(env.DISCORD_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: `${text}\n\n✅ Approve: ${approveUrl}\n🚫 Revoke: ${revokeUrl}`,
      }),
    }).catch(() => {});
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        },
      });
    }

    // 1. User clicks "Request Access" inside the .exe
    if (request.method === "POST" && url.pathname === "/request") {
      const body = await request.json().catch(() => ({}));
      const deviceId = String(body.deviceId || "").trim();
      if (!/^OA-[A-F0-9-]{19}$/.test(deviceId)) return json({ error: "Invalid deviceId" }, 400);

      const existing = await env.DEVICES.get(deviceId, "json");
      if (existing?.status === "approved") {
        const token = await signDeviceToken(deviceId, env.LICENSE_PRIVATE_KEY);
        return json({ status: "approved", token });
      }
      if (existing?.status === "revoked") {
        return json({ status: "revoked" });
      }

      const record = {
        deviceId,
        name: String(body.name || "").slice(0, 80),
        hostname: String(body.hostname || "").slice(0, 80),
        appVersion: String(body.appVersion || "").slice(0, 20),
        status: "pending",
        requestedAt: Date.now(),
      };
      await env.DEVICES.put(deviceId, JSON.stringify(record));
      await notifyOwner(env, url, record);
      return json({ status: "pending" });
    }

    // 2. App polls or checks on launch whether this deviceId is approved, revoked, or outdated
    if (request.method === "GET" && url.pathname === "/status") {
      const deviceId = String(url.searchParams.get("deviceId") || "").trim();
      if (!deviceId) return json({ error: "Missing deviceId" }, 400);

      const appVersion = String(url.searchParams.get("appVersion") || "").trim();
      const minVersion = (await env.DEVICES.get("_config:minVersion")) || "";
      if (minVersion && appVersion && compareVersions(appVersion, minVersion) < 0) {
        return json({
          status: "update_required",
          minVersion,
          downloadUrl: "https://amire49.github.io/overlay-assistant/",
        });
      }

      const record = await env.DEVICES.get(deviceId, "json");
      if (!record) return json({ status: "unrequested" });

      // Store last-seen in a separate key so /status never overwrites approval status in a race
      const now = Date.now();
      const seen = await env.DEVICES.get(`seen:${deviceId}`, "json");
      if (!seen || now - seen.lastSeenAt > 60000 || (appVersion && seen.appVersion !== appVersion)) {
        await env.DEVICES.put(`seen:${deviceId}`, JSON.stringify({ lastSeenAt: now, appVersion: appVersion || seen?.appVersion || "" }));
      }

      if (record.status === "approved") {
        const token = await signDeviceToken(deviceId, env.LICENSE_PRIVATE_KEY);
        return json({ status: "approved", token });
      }
      return json({ status: record.status });
    }

    // 3. Browser Admin Dashboard (`/admin?secret=...`)
    if (request.method === "GET" && url.pathname === "/admin") {
      const secret = url.searchParams.get("secret");
      if (!env.ADMIN_SECRET || secret !== env.ADMIN_SECRET) return new Response("Unauthorized", { status: 401 });

      const filter = url.searchParams.get("filter") || "all";
      const minVersion = (await env.DEVICES.get("_config:minVersion")) || "";
      const list = await env.DEVICES.list();
      const deviceKeys = list.keys.filter((k) => !k.name.startsWith("_config:") && !k.name.startsWith("seen:"));
      const allRows = (await Promise.all(deviceKeys.map(async (k) => {
        const rec = await env.DEVICES.get(k.name, "json");
        if (!rec) return null;
        const seen = await env.DEVICES.get(`seen:${k.name}`, "json");
        return {
          ...rec,
          lastSeenAt: seen?.lastSeenAt || rec.lastSeenAt || rec.requestedAt,
          appVersion: seen?.appVersion || rec.appVersion,
        };
      }))).filter(Boolean);
      allRows.sort((a, b) => (b.lastSeenAt || b.requestedAt || 0) - (a.lastSeenAt || a.requestedAt || 0));

      const counts = {
        all: allRows.length,
        approved: allRows.filter((r) => r.status === "approved").length,
        pending: allRows.filter((r) => r.status === "pending").length,
        revoked: allRows.filter((r) => r.status === "revoked").length,
      };
      const rows = filter === "all" ? allRows : allRows.filter((r) => r.status === filter);

      const fmtTime = (ts) => (ts ? new Date(ts).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "—");
      const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[m]);
      const actionButtons = (r) => {
        const base = `deviceId=${encodeURIComponent(r.deviceId)}&secret=${encodeURIComponent(secret)}`;
        const btns = [];
        if (r.status !== "approved") btns.push(`<a class="btn ok" href="/admin/decide?${base}&action=approve">Approve</a>`);
        if (r.status !== "revoked") btns.push(`<a class="btn no" href="/admin/decide?${base}&action=revoke">${r.status === "pending" ? "Deny" : "Revoke"}</a>`);
        btns.push(`<a class="btn del" href="/admin/decide?${base}&action=delete" onclick="return confirm('Delete this device record?')">Delete</a>`);
        return btns.join("");
      };

      const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Overlay Assistant — Device Dashboard</title>
<style>
*{box-sizing:border-box}body{font:14px/1.5 system-ui,-apple-system,sans-serif;background:#09090b;color:#fafafa;max-width:1040px;margin:32px auto;padding:0 20px}
h1{margin:0 0 6px;font-size:24px;letter-spacing:-.02em}.sub{color:#a1a1aa;margin:0 0 22px;font-size:13px}
.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:20px}
.stat{background:#111114;border:1px solid #27272a;border-radius:12px;padding:14px 16px}
.stat .k{font-size:12px;color:#a1a1aa;text-transform:uppercase;letter-spacing:.05em}.stat .v{font-size:26px;font-weight:700;margin-top:4px}
.v.ok-c{color:#34d399}.v.pend-c{color:#fbbf24}.v.no-c{color:#fb7185}
.toolbar{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;margin-bottom:16px}
.tabs{display:flex;gap:6px}.tab{padding:6px 12px;border-radius:8px;text-decoration:none;color:#a1a1aa;background:#111114;border:1px solid #27272a;font-size:13px;font-weight:500}
.tab.active{color:#fafafa;background:#27272a;border-color:#3f3f46}
.ver-form{display:flex;gap:8px;align-items:center;background:#111114;padding:8px 12px;border-radius:10px;border:1px solid #27272a;font-size:13px}
input{background:#09090b;color:#fafafa;border:1px solid #3f3f46;border-radius:6px;padding:5px 10px;font:inherit}
.card{background:#111114;border:1px solid #27272a;border-radius:12px;overflow-x:auto}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:12px 14px;border-bottom:1px solid #1e1e24;font-size:13px}
th{color:#a1a1aa;font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.04em}
tr:last-child td{border-bottom:none}
.pill{padding:3px 9px;border-radius:99px;font-size:12px;font-weight:600;text-transform:capitalize}
.pill.approved{background:rgba(52,211,153,.14);color:#34d399}
.pill.pending{background:rgba(251,191,36,.14);color:#fbbf24}
.pill.revoked{background:rgba(251,113,133,.14);color:#fb7185}
a.btn,button{display:inline-block;padding:5px 11px;border-radius:6px;text-decoration:none;font-weight:600;font-size:12px;margin-right:6px;border:none;cursor:pointer}
.ok{background:#059669;color:#fff}.no{background:#e11d48;color:#fff}.del{background:#27272a;color:#a1a1aa}
.del:hover{color:#fafafa;background:#3f3f46}
@media(max-width:720px){.stats{grid-template-columns:repeat(2,1fr)}}
</style></head>
<body>
<h1>Overlay Assistant — Device Dashboard</h1>
<p class="sub">Approve, track, and revoke per-device access in real time.</p>
<div class="stats">
  <div class="stat"><div class="k">Total Devices</div><div class="v">${counts.all}</div></div>
  <div class="stat"><div class="k">Approved</div><div class="v ok-c">${counts.approved}</div></div>
  <div class="stat"><div class="k">Pending</div><div class="v pend-c">${counts.pending}</div></div>
  <div class="stat"><div class="k">Revoked</div><div class="v no-c">${counts.revoked}</div></div>
</div>
<div class="toolbar">
  <div class="tabs">
    <a class="tab ${filter === "all" ? "active" : ""}" href="/admin?secret=${encodeURIComponent(secret)}&filter=all">All (${counts.all})</a>
    <a class="tab ${filter === "pending" ? "active" : ""}" href="/admin?secret=${encodeURIComponent(secret)}&filter=pending">Pending (${counts.pending})</a>
    <a class="tab ${filter === "approved" ? "active" : ""}" href="/admin?secret=${encodeURIComponent(secret)}&filter=approved">Approved (${counts.approved})</a>
    <a class="tab ${filter === "revoked" ? "active" : ""}" href="/admin?secret=${encodeURIComponent(secret)}&filter=revoked">Revoked (${counts.revoked})</a>
  </div>
  <form class="ver-form" method="GET" action="/admin/min-version">
    <input type="hidden" name="secret" value="${esc(secret)}">
    <label>Min version:</label>
    <input type="text" name="minVersion" value="${esc(minVersion)}" placeholder="e.g. 0.1.7" size="10">
    <button class="ok" type="submit">Save</button>
  </form>
</div>
<div class="card"><table>
<tr><th>User</th><th>PC</th><th>Device ID</th><th>Version</th><th>Last Seen</th><th>Status</th><th>Actions</th></tr>
${rows.length ? rows.map((r) => `<tr><td>${esc(r.name || "—")}</td><td>${esc(r.hostname || "—")}</td><td><code>${esc(r.deviceId)}</code></td><td>${esc(r.appVersion || "—")}</td><td>${esc(fmtTime(r.lastSeenAt || r.requestedAt))}</td><td><span class="pill ${esc(r.status)}">${esc(r.status)}</span></td><td>${actionButtons(r)}</td></tr>`).join("") : `<tr><td colspan="7" style="text-align:center;color:#71717a;padding:28px">No devices in this view.</td></tr>`}
</table></div>
</body></html>`;
      return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    }

    // 3b. Set minimum required version from Admin Dashboard
    if (request.method === "GET" && url.pathname === "/admin/min-version") {
      const secret = url.searchParams.get("secret");
      if (!env.ADMIN_SECRET || secret !== env.ADMIN_SECRET) return new Response("Unauthorized", { status: 401 });
      const minVersion = String(url.searchParams.get("minVersion") || "").trim();
      if (minVersion) await env.DEVICES.put("_config:minVersion", minVersion);
      else await env.DEVICES.delete("_config:minVersion");
      return Response.redirect(`${url.origin}/admin?secret=${encodeURIComponent(secret)}`, 302);
    }

    // 4. One-click Approve / Revoke / Delete link (Discord/browser)
    if (request.method === "GET" && url.pathname === "/admin/decide") {
      const secret = url.searchParams.get("secret");
      if (!env.ADMIN_SECRET || secret !== env.ADMIN_SECRET) return new Response("Unauthorized", { status: 401 });

      const deviceId = String(url.searchParams.get("deviceId") || "").trim();
      const action = url.searchParams.get("action");
      if (!deviceId || !["approve", "revoke", "delete"].includes(action)) return new Response("Bad request", { status: 400 });

      if (action === "delete") {
        await env.DEVICES.delete(deviceId);
        return Response.redirect(`${url.origin}/admin?secret=${encodeURIComponent(secret)}`, 302);
      }

      const record = (await env.DEVICES.get(deviceId, "json")) || { deviceId };
      record.status = action === "approve" ? "approved" : "revoked";
      record.updatedAt = Date.now();
      await env.DEVICES.put(deviceId, JSON.stringify(record));

      return Response.redirect(`${url.origin}/admin?secret=${encodeURIComponent(secret)}`, 302);
    }

    // 5. Telegram inline button & command webhook
    if (request.method === "POST" && url.pathname === "/telegram-webhook") {
      const update = await request.json().catch(() => ({}));
      const dashUrl = `${url.origin}/admin?secret=${encodeURIComponent(env.ADMIN_SECRET)}`;

      // Handle /dashboard or /devices command in Telegram
      const msg = update.message;
      if (msg && String(msg.chat?.id) === String(env.TELEGRAM_CHAT_ID) && /^\/(dashboard|devices|start)/i.test(msg.text || "")) {
        const list = await env.DEVICES.list();
        const keys = list.keys.filter((k) => !k.name.startsWith("_config:") && !k.name.startsWith("seen:"));
        const rows = (await Promise.all(keys.map((k) => env.DEVICES.get(k.name, "json")))).filter(Boolean);
        const approved = rows.filter((r) => r.status === "approved").length;
        const pending = rows.filter((r) => r.status === "pending").length;
        const revoked = rows.filter((r) => r.status === "revoked").length;

        await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: env.TELEGRAM_CHAT_ID,
            text: `📊 Overlay Assistant Dashboard\nTotal: ${rows.length} | ✅ Approved: ${approved} | ⏳ Pending: ${pending} | 🚫 Revoked: ${revoked}`,
            reply_markup: { inline_keyboard: [[{ text: "📊 Open Tracking Dashboard", url: dashUrl }]] },
          }),
        }).catch(() => {});
        return json({ ok: true });
      }

      const cb = update.callback_query;
      if (cb && String(cb.from?.id) === String(env.TELEGRAM_CHAT_ID)) {
        const [action, deviceId] = String(cb.data || "").split(":");
        if (["approve", "revoke"].includes(action) && deviceId) {
          const record = (await env.DEVICES.get(deviceId, "json")) || { deviceId };
          record.status = action === "approve" ? "approved" : "revoked";
          record.updatedAt = Date.now();
          await env.DEVICES.put(deviceId, JSON.stringify(record));

          const statusBadge = record.status === "approved" ? "✅ APPROVED" : "🚫 REVOKED";
          const nextBtn = record.status === "approved"
            ? { text: "🚫 Revoke Access", callback_data: `revoke:${deviceId}` }
            : { text: "✅ Re-Approve", callback_data: `approve:${deviceId}` };
          const updatedText =
            `${statusBadge}\n` +
            `Name: ${record.name || "(none)"}\n` +
            `PC: ${record.hostname || "unknown"}\n` +
            `Device ID: ${record.deviceId}\n` +
            `Version: ${record.appVersion || "?"}`;

          await Promise.allSettled([
            fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/editMessageText`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                chat_id: cb.message.chat.id,
                message_id: cb.message.message_id,
                text: updatedText,
                reply_markup: { inline_keyboard: [[nextBtn], [{ text: "📊 Open Dashboard", url: dashUrl }]] },
              }),
            }),
            fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ callback_query_id: cb.id, text: `${statusBadge}: ${deviceId}` }),
            }),
          ]);
        }
      }
      return json({ ok: true });
    }

    return json({ ok: true, service: "overlay-assistant-license" });
  },
};

