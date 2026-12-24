async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  return res.json();
}

let remoteUrlDirty = false;
const remoteInput = document.getElementById("remoteUrlInput");
remoteInput.addEventListener("input", () => {
  remoteUrlDirty = true;
});

async function refreshState() {
  try {
    const info = await fetchJson("./api/pairing/info");
    document.getElementById("pairingCode").textContent = info.pairingCode;

    const lanList = document.getElementById("lanList");
    lanList.innerHTML = "";
    for (const url of info.lanUrls || []) {
      const li = document.createElement("li");
      li.textContent = url;
      lanList.appendChild(li);
    }

    if (!remoteUrlDirty) {
      remoteInput.value = info.remoteUrl || "";
    }

    document.getElementById("autoApproveToggle").checked = info.autoApproveRemainingSec > 0;
    document.getElementById("remoteApprovalToggle").checked = Boolean(info.remoteToolApprovalEnabled);

    const pending = (info.pendingRequests || []).filter((r) => r.status === "pending");
    document.getElementById("pendingCount").textContent = String(pending.length);
    const pendingEl = document.getElementById("pendingList");
    if (pending.length === 0) {
      pendingEl.className = "list-empty";
      pendingEl.textContent = "No pending requests. Scan the QR code from the Android app.";
    } else {
      pendingEl.className = "";
      pendingEl.innerHTML = "";
      for (const req of pending) {
        const row = document.createElement("div");
        row.className = "device-row";
        row.innerHTML = `
          <div>
            <strong>${escapeHtml(req.deviceName)}</strong>
            <div class="device-meta">${escapeHtml(req.deviceModel || "Android")} · ${new Date(req.createdAt).toLocaleTimeString()}</div>
          </div>
          <div style="display:flex;gap:6px;">
            <button class="btn primary" data-approve="${escapeHtml(req.requestId)}">Approve</button>
            <button class="btn danger" data-deny="${escapeHtml(req.requestId)}">Deny</button>
          </div>
        `;
        pendingEl.appendChild(row);
      }
    }

    const paired = info.pairedDevices || [];
    document.getElementById("pairedCount").textContent = String(paired.length);
    const pairedEl = document.getElementById("pairedList");
    if (paired.length === 0) {
      pairedEl.className = "list-empty";
      pairedEl.textContent = "No paired Android devices yet.";
    } else {
      pairedEl.className = "";
      pairedEl.innerHTML = "";
      for (const dev of paired) {
        const row = document.createElement("div");
        row.className = "device-row";
        row.innerHTML = `
          <div>
            <strong>${escapeHtml(dev.deviceName)}</strong>
            <div class="device-meta">${escapeHtml(dev.deviceModel || "Android")} · Last seen ${new Date(dev.lastSeenAt).toLocaleString()}</div>
          </div>
          <button class="btn danger" data-revoke="${escapeHtml(dev.deviceId)}">Revoke</button>
        `;
        pairedEl.appendChild(row);
      }
    }

    const eventsEl = document.getElementById("eventsList");
    eventsEl.innerHTML = "";
    for (const ev of info.recentEvents || []) {
      const li = document.createElement("li");
      li.innerHTML = `<span><strong>${escapeHtml(ev.type)}</strong> — ${escapeHtml(ev.summary)}</span><span class="device-meta">${new Date(ev.timestamp).toLocaleTimeString()}</span>`;
      eventsEl.appendChild(li);
    }

    const peerData = await fetchJson("./api/peers");
    renderPeers(peerData);
  } catch {
    document.getElementById("statusBadge").textContent = "Reconnecting...";
  }
}

function renderPeers(peerData) {
  const nearbyWrap = document.getElementById("nearbyList");
  nearbyWrap.innerHTML = "";
  for (const np of peerData.nearbyPeers || []) {
    const btn = document.createElement("button");
    btn.className = "nearby-chip";
    btn.textContent = `Nearby: ${np.hostname} (${np.url})`;
    btn.addEventListener("click", () => {
      document.getElementById("peerUrlInput").value = np.url;
      document.getElementById("peerNameInput").value = np.hostname;
    });
    nearbyWrap.appendChild(btn);
  }

  const peers = peerData.peers || [];
  document.getElementById("peersCount").textContent = String(peers.length);
  const peersEl = document.getElementById("peersList");
  if (peers.length === 0) {
    peersEl.className = "list-empty";
    peersEl.textContent = "No other Antigravity PCs linked yet.";
  } else {
    peersEl.className = "";
    peersEl.innerHTML = "";
    for (const p of peers) {
      const row = document.createElement("div");
      row.className = "device-row";
      const stateLabel = p.online ? "Online" : "Cached Offline";
      row.innerHTML = `
        <div>
          <strong>${escapeHtml(p.name)}</strong> <span class="pill">${stateLabel}</span>
          <div class="device-meta">${escapeHtml(p.url)} · ${p.projectCount} projects · ${p.conversationCount} chats</div>
        </div>
        <button class="btn danger" data-unlink-peer="${escapeHtml(p.peerId)}">Unlink</button>
      `;
      peersEl.appendChild(row);
    }
  }
}

function reloadQr() {
  document.getElementById("qrImg").src = `./api/pairing/qr.svg?t=${Date.now()}`;
}

document.getElementById("copyCodeBtn").addEventListener("click", async () => {
  const code = document.getElementById("pairingCode").textContent;
  await navigator.clipboard.writeText(code);
});

document.getElementById("rotateCodeBtn").addEventListener("click", async () => {
  await fetchJson("./api/pairing/rotate", { method: "POST" });
  reloadQr();
  refreshState();
});

document.getElementById("saveRemoteBtn").addEventListener("click", async () => {
  await fetchJson("./api/config/remote-url", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ remoteUrl: remoteInput.value }),
  });
  remoteUrlDirty = false;
  reloadQr();
  refreshState();
});

document.getElementById("autoApproveToggle").addEventListener("change", async (e) => {
  await fetchJson("./api/config/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ autoApproveMinutes: e.target.checked ? 10 : 0 }),
  });
  refreshState();
});

document.getElementById("remoteApprovalToggle").addEventListener("change", async (e) => {
  await fetchJson("./api/config/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ remoteToolApprovalEnabled: e.target.checked }),
  });
  refreshState();
});

document.getElementById("linkPeerBtn").addEventListener("click", async () => {
  const url = document.getElementById("peerUrlInput").value.trim();
  const code = document.getElementById("peerCodeInput").value.trim();
  const name = document.getElementById("peerNameInput").value.trim();
  const statusEl = document.getElementById("peerStatus");
  if (!url || !code) {
    statusEl.textContent = "Enter both PC URL and pairing code.";
    return;
  }
  statusEl.textContent = "Pairing with peer PC...";
  const res = await fetchJson("./api/peers/link", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url, code, name }),
  });
  statusEl.textContent = res.ok ? `Linked ${res.peer?.name || url}!` : `Error: ${res.error || "Failed"}`;
  refreshState();
});

document.getElementById("syncPeersBtn").addEventListener("click", async () => {
  const statusEl = document.getElementById("peerStatus");
  statusEl.textContent = "Syncing projects and chats from linked PCs...";
  await fetchJson("./api/peers/sync", { method: "POST" });
  statusEl.textContent = "Sync complete.";
  refreshState();
});

document.body.addEventListener("click", async (e) => {
  const approveId = e.target.getAttribute("data-approve");
  const denyId = e.target.getAttribute("data-deny");
  const revokeId = e.target.getAttribute("data-revoke");
  const unlinkPeerId = e.target.getAttribute("data-unlink-peer");
  if (approveId) {
    await fetchJson(`./api/pairing/approve/${encodeURIComponent(approveId)}`, { method: "POST" });
    refreshState();
  } else if (denyId) {
    await fetchJson(`./api/pairing/deny/${encodeURIComponent(denyId)}`, { method: "POST" });
    refreshState();
  } else if (revokeId) {
    await fetchJson(`./api/pairing/devices/${encodeURIComponent(revokeId)}`, { method: "DELETE" });
    refreshState();
  } else if (unlinkPeerId) {
    await fetchJson(`./api/peers/${encodeURIComponent(unlinkPeerId)}`, { method: "DELETE" });
    refreshState();
  }
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

refreshState();
setInterval(refreshState, 2500);
