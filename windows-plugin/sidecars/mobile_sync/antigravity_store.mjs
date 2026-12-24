import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const HOME = os.homedir();
const GEMINI_DIR = path.join(HOME, ".gemini");
const ANTIGRAVITY_DIR = path.join(GEMINI_DIR, "antigravity");
const CONFIG_DIR = path.join(GEMINI_DIR, "config");

export const PATHS = {
  geminiDir: GEMINI_DIR,
  antigravityDir: ANTIGRAVITY_DIR,
  brainDir: path.join(ANTIGRAVITY_DIR, "brain"),
  summaryDb: path.join(ANTIGRAVITY_DIR, "conversation_summaries.db"),
  builtinDir: path.join(ANTIGRAVITY_DIR, "builtin"),
  configDir: CONFIG_DIR,
  configJson: path.join(CONFIG_DIR, "config.json"),
  mcpConfigJson: path.join(CONFIG_DIR, "mcp_config.json"),
  projectsDir: path.join(CONFIG_DIR, "projects"),
  pluginsDir: path.join(CONFIG_DIR, "plugins"),
  skillsDir: path.join(CONFIG_DIR, "skills"),
  sidecarsDir: path.join(CONFIG_DIR, "sidecars"),
  pluginDataDir: path.join(ANTIGRAVITY_DIR, "plugin_data", "antigravity-mobile-sync"),
  agentApiBat: path.join(ANTIGRAVITY_DIR, "bin", "agentapi.bat"),
  languageServerExe: path.join(
    process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local"),
    "Programs",
    "antigravity",
    "resources",
    "bin",
    "language_server.exe"
  ),
};

const STATE_FILES = {
  devices: path.join(PATHS.pluginDataDir, "devices.json"),
  schedules: path.join(PATHS.pluginDataDir, "schedules.json"),
  mobileChats: path.join(PATHS.pluginDataDir, "mobile_chats.json"),
  peers: path.join(PATHS.pluginDataDir, "peers.json"),
  peerCacheDir: path.join(PATHS.pluginDataDir, "peer_cache"),
  annotations: path.join(PATHS.pluginDataDir, "conversation_annotations.json"),
  runtime: path.join(PATHS.pluginDataDir, "bridge-runtime.json"),
};

function ensurePluginDataDir() {
  fs.mkdirSync(PATHS.pluginDataDir, { recursive: true });
  fs.mkdirSync(STATE_FILES.peerCacheDir, { recursive: true });
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  ensurePluginDataDir();
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

function generatePairingCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += alphabet[bytes[i] % alphabet.length];
    if (i === 3) out += "-";
  }
  return out;
}

export class AntigravityStore {
  constructor() {
    ensurePluginDataDir();
    this.state = this.#loadDevicesState();
    this.schedules = readJsonSafe(STATE_FILES.schedules, []);
    this.mobileChats = readJsonSafe(STATE_FILES.mobileChats, {});
    this.peers = readJsonSafe(STATE_FILES.peers, []);
    this.annotations = readJsonSafe(STATE_FILES.annotations, {});
    this.pendingApprovals = new Map();
    this.pendingMobileUserMessages = new Map();
    this.recentEvents = [];
  }

  queuePendingMobileMessage(conversationId, text) {
    const cid = String(conversationId || "").trim();
    const clean = String(text || "").trim();
    if (!cid || !clean) return;
    const now = Date.now();
    const existing = (this.pendingMobileUserMessages.get(cid) || []).filter((e) => now - e.createdAt < 90_000);
    existing.push({ text: clean, createdAt: now });
    this.pendingMobileUserMessages.set(cid, existing);
  }

  consumePendingMobileMessages(conversationId) {
    const cid = String(conversationId || "").trim();
    if (!cid) return [];
    const now = Date.now();
    const items = (this.pendingMobileUserMessages.get(cid) || [])
      .filter((e) => now - e.createdAt < 90_000)
      .map((e) => e.text);
    this.pendingMobileUserMessages.delete(cid);
    return items;
  }

  #loadDevicesState() {
    const raw = readJsonSafe(STATE_FILES.devices, null);
    if (raw && raw.pairingCode) {
      return {
        pairingCode: raw.pairingCode,
        remoteUrl: raw.remoteUrl || "",
        autoApproveUntil: raw.autoApproveUntil || 0,
        remoteToolApprovalEnabled: Boolean(raw.remoteToolApprovalEnabled),
        pairedDevices: Array.isArray(raw.pairedDevices) ? raw.pairedDevices : [],
        pendingRequests: Array.isArray(raw.pendingRequests) ? raw.pendingRequests : [],
      };
    }
    const fresh = {
      pairingCode: generatePairingCode(),
      remoteUrl: "",
      autoApproveUntil: 0,
      remoteToolApprovalEnabled: false,
      pairedDevices: [],
      pendingRequests: [],
    };
    writeJsonAtomic(STATE_FILES.devices, fresh);
    return fresh;
  }

  #saveDevicesState() {
    writeJsonAtomic(STATE_FILES.devices, this.state);
  }

  saveRuntimeInfo(port, hostUrls) {
    writeJsonAtomic(STATE_FILES.runtime, {
      port,
      hostUrls,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    });
  }

  pushEvent(type, summary) {
    this.recentEvents.unshift({
      id: crypto.randomUUID(),
      type,
      summary,
      timestamp: new Date().toISOString(),
    });
    if (this.recentEvents.length > 50) this.recentEvents.length = 50;
  }

  // -------------------- Pairing & Device Auth --------------------

  getLanIpv4Addresses() {
    const nets = os.networkInterfaces();
    const ips = [];
    for (const [name, addrs] of Object.entries(nets)) {
      if (!addrs) continue;
      for (const addr of addrs) {
        if (addr.family === "IPv4" && !addr.internal) {
          ips.push({ iface: name, address: addr.address });
        }
      }
    }
    // Prefer standard Wi-Fi/Ethernet RFC1918 addresses ahead of virtual adapters
    ips.sort((a, b) => {
      const score = (x) => {
        let s = 0;
        if (/wi-?fi|wlan|ethernet/i.test(x.iface)) s += 10;
        if (x.address.startsWith("192.168.")) s += 5;
        else if (x.address.startsWith("10.")) s += 4;
        else if (/vethernet|wsl|docker|vmware|virtualbox/i.test(x.iface)) s -= 10;
        return s;
      };
      return score(b) - score(a);
    });
    return ips;
  }

  getLiveCloudflareUrl() {
    const saved = (this.state.remoteUrl || "").trim().replace(/\/+$/, "");
    if (saved) return saved;
    try {
      const cfLog = path.join(os.tmpdir(), "cloudflared_mobile_sync.log");
      if (fs.existsSync(cfLog)) {
        const text = fs.readFileSync(cfLog, "utf8").replace(/\0/g, "");
        const matches = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/gi);
        if (matches && matches.length > 0) {
          return matches[matches.length - 1];
        }
      }
    } catch {
      // ignore log read failure
    }
    return "";
  }

  #findCloudflaredBin() {
    const candidates = [
      "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe",
      "C:\\Program Files\\cloudflared\\cloudflared.exe",
      "cloudflared",
    ];
    for (const c of candidates) {
      if (c === "cloudflared" || fs.existsSync(c)) return c;
    }
    return "";
  }

  async ensureCloudflareTunnel(port) {
    const existing = this.getLiveCloudflareUrl();
    if (existing) {
      try {
        const r = await fetch(`${existing}/health`, { signal: AbortSignal.timeout(2500) });
        if (r.ok) {
          if (this.state.remoteUrl !== existing) {
            this.setRemoteUrl(existing);
          }
          return existing;
        }
      } catch {
        // existing URL unreachable; launch a fresh tunnel below
      }
    }

    if (this._tunnelPromise) return this._tunnelPromise;

    this._tunnelPromise = (async () => {
      const cfBin = this.#findCloudflaredBin();
      if (!cfBin) return existing;
      const cfLog = path.join(os.tmpdir(), "cloudflared_mobile_sync.log");
      try {
        if (this._tunnelProc && !this._tunnelProc.killed) {
          try { this._tunnelProc.kill(); } catch { /* ignore */ }
        }
        const logStream = fs.createWriteStream(cfLog, { flags: "w" });
        const proc = spawn(
          cfBin,
          ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`],
          { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: true }
        );
        this._tunnelProc = proc;
        proc.unref();

        const foundUrl = await new Promise((resolve) => {
          let buf = "";
          let settled = false;
          const finish = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(val);
          };
          const timer = setTimeout(() => finish(""), 15000);
          const onChunk = (chunk) => {
            const s = chunk.toString("utf8");
            logStream.write(s);
            buf += s;
            const m = buf.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
            if (m) finish(m[0]);
          };
          proc.stdout.on("data", onChunk);
          proc.stderr.on("data", onChunk);
          proc.on("error", () => finish(""));
          proc.on("exit", () => finish(""));
        });

        if (foundUrl) {
          this.setRemoteUrl(foundUrl);
          this.pushEvent("tunnel_started", `Cloudflare tunnel live: ${foundUrl}`);
          return foundUrl;
        }
      } catch {
        // ignore tunnel launch failure
      }
      return existing;
    })().finally(() => {
      this._tunnelPromise = null;
    });

    return this._tunnelPromise;
  }

  getPairingInfo(port) {
    const lanIps = this.getLanIpv4Addresses();
    const lanUrls = lanIps.map((x) => `http://${x.address}:${port}`);
    const activeRemote = this.getLiveCloudflareUrl();
    const primaryUrl = activeRemote || lanUrls[0] || `http://127.0.0.1:${port}`;
    const qrObj = {
      v: 1,
      url: activeRemote || lanUrls[0] || `http://127.0.0.1:${port}`,
      code: this.state.pairingCode,
    };
    if (activeRemote) {
      qrObj.remoteUrl = activeRemote;
    }
    const qrPayload = JSON.stringify(qrObj);
    return {
      hostname: os.hostname(),
      port,
      pairingCode: this.state.pairingCode,
      lanIps,
      lanUrls,
      remoteUrl: activeRemote,
      primaryUrl,
      qrPayload,
      autoApproveRemainingSec: Math.max(0, Math.floor((this.state.autoApproveUntil - Date.now()) / 1000)),
      remoteToolApprovalEnabled: this.state.remoteToolApprovalEnabled,
      pendingRequests: this.state.pendingRequests,
      pairedDevices: this.state.pairedDevices.map((d) => ({
        deviceId: d.deviceId,
        deviceName: d.deviceName,
        deviceModel: d.deviceModel,
        pairedAt: d.pairedAt,
        lastSeenAt: d.lastSeenAt,
      })),
      recentEvents: this.recentEvents.slice(0, 20),
    };
  }

  rotatePairingCode() {
    this.state.pairingCode = generatePairingCode();
    this.#saveDevicesState();
    this.pushEvent("pairing_rotated", "Pairing code rotated");
    return this.state.pairingCode;
  }

  setRemoteUrl(remoteUrl) {
    this.state.remoteUrl = (remoteUrl || "").trim().replace(/\/+$/, "");
    this.#saveDevicesState();
    this.pushEvent("config_updated", `Remote URL set to ${this.state.remoteUrl || "(none)"}`);
    return this.state.remoteUrl;
  }

  updateBridgeSettings({ autoApproveMinutes, remoteToolApprovalEnabled }) {
    if (typeof autoApproveMinutes === "number") {
      this.state.autoApproveUntil = autoApproveMinutes > 0 ? Date.now() + autoApproveMinutes * 60_000 : 0;
    }
    if (typeof remoteToolApprovalEnabled === "boolean") {
      this.state.remoteToolApprovalEnabled = remoteToolApprovalEnabled;
    }
    this.#saveDevicesState();
    this.pushEvent(
      "settings_updated",
      `Remote approvals: ${this.state.remoteToolApprovalEnabled ? "ON" : "OFF"}`
    );
  }

  requestPairing({ code, deviceName, deviceModel }) {
    const normalizedInput = String(code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    const normalizedExpected = this.state.pairingCode.replace(/[^A-Z0-9]/g, "");
    if (!normalizedInput || normalizedInput !== normalizedExpected) {
      return { ok: false, error: "Invalid pairing code" };
    }

    const requestId = crypto.randomUUID();
    const autoApprove = Date.now() < this.state.autoApproveUntil;
    if (autoApprove) {
      const device = this.#issuePairedDevice(deviceName || "Android Device", deviceModel || "");
      this.pushEvent("device_paired", `Auto-approved ${device.deviceName}`);
      return {
        ok: true,
        status: "approved",
        requestId,
        deviceId: device.deviceId,
        token: device.token,
        hostname: os.hostname(),
      };
    }

    // Reuse or replace existing pending request for same device name
    this.state.pendingRequests = this.state.pendingRequests.filter(
      (r) => Date.now() - new Date(r.createdAt).getTime() < 10 * 60_000
    );
    const reqObj = {
      requestId,
      deviceName: (deviceName || "Android Device").slice(0, 64),
      deviceModel: (deviceModel || "").slice(0, 64),
      createdAt: new Date().toISOString(),
      status: "pending",
      token: null,
      deviceId: null,
    };
    this.state.pendingRequests.unshift(reqObj);
    this.#saveDevicesState();
    this.pushEvent("pairing_requested", `${reqObj.deviceName} requested pairing`);
    return {
      ok: true,
      status: "pending",
      requestId,
      hostname: os.hostname(),
    };
  }

  pollPairingStatus(requestId) {
    const reqObj = this.state.pendingRequests.find((r) => r.requestId === requestId);
    if (!reqObj) return { ok: false, status: "not_found" };
    return {
      ok: true,
      status: reqObj.status,
      requestId: reqObj.requestId,
      deviceId: reqObj.deviceId,
      token: reqObj.status === "approved" ? reqObj.token : null,
      hostname: os.hostname(),
    };
  }

  approvePairingRequest(requestId) {
    const reqObj = this.state.pendingRequests.find((r) => r.requestId === requestId);
    if (!reqObj) return null;
    if (reqObj.status === "approved" && reqObj.token) return reqObj;
    const device = this.#issuePairedDevice(reqObj.deviceName, reqObj.deviceModel);
    reqObj.status = "approved";
    reqObj.deviceId = device.deviceId;
    reqObj.token = device.token;
    this.#saveDevicesState();
    this.pushEvent("device_paired", `Approved ${device.deviceName}`);
    return reqObj;
  }

  denyPairingRequest(requestId) {
    const idx = this.state.pendingRequests.findIndex((r) => r.requestId === requestId);
    if (idx === -1) return false;
    const [removed] = this.state.pendingRequests.splice(idx, 1);
    this.#saveDevicesState();
    this.pushEvent("pairing_denied", `Denied ${removed.deviceName}`);
    return true;
  }

  revokeDevice(deviceId) {
    const idx = this.state.pairedDevices.findIndex((d) => d.deviceId === deviceId);
    if (idx === -1) return false;
    const [removed] = this.state.pairedDevices.splice(idx, 1);
    this.#saveDevicesState();
    this.pushEvent("device_revoked", `Revoked ${removed.deviceName}`);
    return true;
  }

  #issuePairedDevice(deviceName, deviceModel) {
    const deviceId = crypto.randomUUID();
    const token = `agy_${crypto.randomBytes(32).toString("hex")}`;
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const entry = {
      deviceId,
      deviceName,
      deviceModel,
      tokenHash,
      pairedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    };
    this.state.pairedDevices.push(entry);
    this.#saveDevicesState();
    return { ...entry, token };
  }

  verifyBearerToken(token) {
    if (!token) return null;
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    const device = this.state.pairedDevices.find((d) => d.tokenHash === hash);
    if (device) {
      device.lastSeenAt = new Date().toISOString();
      return device;
    }
    return null;
  }

  // -------------------- Antigravity DB & Transcripts --------------------

  #withSummaryDb(fn) {
    if (!fs.existsSync(PATHS.summaryDb)) return null;
    for (let attempt = 0; attempt < 3; attempt++) {
      let db = null;
      try {
        db = new DatabaseSync(PATHS.summaryDb, { readOnly: true });
        return fn(db);
      } catch (err) {
        if (attempt === 2) return null;
      } finally {
        try {
          if (db) db.close();
        } catch {
          // ignore
        }
      }
    }
    return null;
  }

  getConversationRunningState(conversationId) {
    if (!conversationId) return { isRunning: false, status: "CASCADE_RUN_STATUS_IDLE" };
    const row = this.#withSummaryDb((db) =>
      db
        .prepare("SELECT status, not_fully_idle FROM conversation_summaries WHERE conversation_id = ? LIMIT 1")
        .get(conversationId)
    );
    if (!row) return { isRunning: false, status: "CASCADE_RUN_STATUS_IDLE" };
    const isRunning = Boolean(row.not_fully_idle) || row.status === "CASCADE_RUN_STATUS_RUNNING";
    return { isRunning, status: row.status || "CASCADE_RUN_STATUS_IDLE" };
  }

  listConversations(options = {}) {
    const {
      projectId = "",
      includeSubagents = false,
      includeArchived = false,
      limit = 200,
      localOnly = false,
    } = options;
    const byId = new Map();

    const rows =
      this.#withSummaryDb((db) =>
        db
          .prepare(
            `SELECT conversation_id, title, preview, step_count, last_modified_time,
                    workspace_uris, status, source, project_id, agent_name,
                    parent_conversation_id, nesting_depth, not_fully_idle, killed,
                    last_user_input_time, group_id
             FROM conversation_summaries
             ORDER BY last_modified_time DESC
             LIMIT ?`
          )
          .all(limit)
      ) || [];

    const knownSummaryIds = new Set(rows.map((r) => r.conversation_id));

    for (const r of rows) {
      if (r.killed) continue;
      if (!includeSubagents && isSubagentOrInternalRow(r)) continue;
      const item = this.#mapSummaryRow(r);
      byId.set(item.conversationId, item);
    }

    // Also inspect brain/ directories for conversations not yet committed to SQLite
    if (fs.existsSync(PATHS.brainDir)) {
      const dirs = fs.readdirSync(PATHS.brainDir, { withFileTypes: true });
      for (const d of dirs) {
        if (!d.isDirectory() || byId.has(d.name) || knownSummaryIds.has(d.name)) continue;
        const transcriptPath = path.join(PATHS.brainDir, d.name, ".system_generated/logs/transcript.jsonl");
        if (!fs.existsSync(transcriptPath)) continue;
        const firstUser = this.#peekFirstUserLine(transcriptPath);
        if (!firstUser) continue;
        const stat = fs.statSync(transcriptPath);
        byId.set(d.name, {
          conversationId: d.name,
          title: firstUser,
          preview: firstUser,
          stepCount: 1,
          lastModifiedTime: stat.mtime.toISOString(),
          workspaceUris: [],
          status: "CASCADE_RUN_STATUS_IDLE",
          source: "desktop",
          projectId: "outside-of-project",
          agentName: "",
          parentConversationId: "",
          nestingDepth: 0,
          isRunning: false,
          sourceHost: "",
          peerId: "",
        });
      }
    }

    // Merge mobile-originated Gemini API fallback chats synced from Android
    for (const mc of Object.values(this.mobileChats)) {
      if (!byId.has(mc.conversationId)) {
        byId.set(mc.conversationId, {
          conversationId: mc.conversationId,
          title: mc.title || "Mobile Chat",
          preview: mc.preview || "",
          stepCount: Array.isArray(mc.steps) ? mc.steps.length : 0,
          lastModifiedTime: mc.lastModifiedTime || new Date().toISOString(),
          workspaceUris: mc.workspaceUris || [],
          status: "CASCADE_RUN_STATUS_IDLE",
          source: "android_hybrid",
          projectId: mc.projectId || "outside-of-project",
          agentName: "",
          parentConversationId: "",
          nestingDepth: 0,
          isRunning: false,
          sourceHost: "",
          peerId: "",
        });
      }
    }

    // Merge cached conversations from linked other Antigravity PCs
    if (!localOnly) {
      for (const peer of this.peers) {
        const cache = this.#readPeerCache(peer.peerId);
        for (const pc of cache.conversations || []) {
          if (!includeSubagents && isSubagentOrInternalSummary(pc)) continue;
          if (!byId.has(pc.conversationId)) {
            byId.set(pc.conversationId, {
              ...pc,
              sourceHost: peer.name,
              peerId: peer.peerId,
            });
          }
        }
      }
    }

    let list = Array.from(byId.values()).map((c) => {
      const ann = this.annotations[c.conversationId];
      if (!ann) return c;
      return {
        ...c,
        title: ann.title || c.title,
        pinned: Boolean(ann.pinned),
        starred: Boolean(ann.starred),
        archived: Boolean(ann.archived),
      };
    });
    if (!includeArchived) {
      list = list.filter((c) => !c.archived);
    }
    if (projectId && projectId !== "all") {
      list = list.filter((c) => c.projectId === projectId || (c.workspaceUris || []).some((u) => u.includes(projectId)));
    }
    list.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return Date.parse(b.lastModifiedTime || 0) - Date.parse(a.lastModifiedTime || 0);
    });
    return list;
  }

  searchConversations(query) {
    const q = (query || "").trim();
    if (!q) return this.listConversations({ includeSubagents: false, limit: 50 });

    const ftsIds =
      this.#withSummaryDb((db) => {
        const sanitized = q.replace(/["'*()]/g, " ").trim();
        if (!sanitized) return [];
        const ftsExpr = sanitized
          .split(/\s+/)
          .filter(Boolean)
          .map((t) => `"${t}"*`)
          .join(" AND ");
        return db
          .prepare(
            `SELECT DISTINCT conversation_id, bm25(conversations_fts) AS rank
             FROM conversations_fts
             WHERE conversations_fts MATCH ?
             ORDER BY rank
             LIMIT 40`
          )
          .all(ftsExpr)
          .map((r) => r.conversation_id);
      }) || [];

    const all = this.listConversations({ includeSubagents: false, limit: 300 });
    const ftsSet = new Set(ftsIds);
    const lowerQ = q.toLowerCase();
    return all.filter(
      (c) =>
        ftsSet.has(c.conversationId) ||
        c.title.toLowerCase().includes(lowerQ) ||
        c.preview.toLowerCase().includes(lowerQ)
    );
  }

  #mapSummaryRow(r) {
    const uris = String(r.workspace_uris || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      conversationId: r.conversation_id,
      title: cleanTitle(r.title) || (r.agent_name ? `Subagent: ${r.agent_name}` : `Chat ${r.conversation_id.slice(0, 8)}`),
      preview: cleanTitle(r.preview || r.title || ""),
      stepCount: Number(r.step_count || 0),
      lastModifiedTime: normalizeIsoTimestamp(r.last_modified_time),
      workspaceUris: uris,
      status: r.status || "CASCADE_RUN_STATUS_IDLE",
      source: r.source || "desktop",
      projectId: r.project_id || "outside-of-project",
      agentName: r.agent_name || "",
      parentConversationId: r.parent_conversation_id || "",
      nestingDepth: Number(r.nesting_depth || 0),
      isRunning: Boolean(r.not_fully_idle) || r.status === "CASCADE_RUN_STATUS_RUNNING",
      sourceHost: "",
      peerId: "",
      pinned: false,
      starred: false,
      archived: false,
    };
  }

  #peekFirstUserLine(transcriptPath) {
    try {
      const fd = fs.openSync(transcriptPath, "r");
      const buf = Buffer.alloc(65536);
      const bytes = fs.readSync(fd, buf, 0, 65536, 0);
      fs.closeSync(fd);
      const chunk = buf.subarray(0, bytes).toString("utf8");
      const lines = chunk.split(/\r?\n/);
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.type === "USER_INPUT" || obj.source === "USER_EXPLICIT") {
            const cleaned = cleanTitle(obj.content || "");
            if (cleaned) return cleaned.slice(0, 72);
          }
        } catch {
          // ignore partial trailing line
        }
      }
      return "";
    } catch {
      return "";
    }
  }

  getTranscript(conversationId, options = {}) {
    const { afterStep = -1, beforeStep = null, limit = 250 } = options;

    if (this.mobileChats[conversationId] && !fs.existsSync(path.join(PATHS.brainDir, conversationId))) {
      const mc = this.mobileChats[conversationId];
      const allMobileSteps = mc.steps || [];
      const afterSlice = allMobileSteps.filter((s) => s.stepIndex > afterStep);
      const visibleSteps = afterSlice.filter((s) => !isInternalSystemStep(s));
      return {
        conversationId,
        steps: visibleSteps,
        totalSteps: allMobileSteps.length,
        hasMoreOlder: false,
        oldestStepIndex: afterSlice[0]?.stepIndex ?? 0,
        latestStepIndex: afterSlice[afterSlice.length - 1]?.stepIndex ?? afterStep,
      };
    }

    const logDir = path.join(PATHS.brainDir, conversationId, ".system_generated", "logs");
    const compactPath = path.join(logDir, "transcript.jsonl");
    const fullPath = path.join(logDir, "transcript_full.jsonl");

    const sourcePath = fs.existsSync(compactPath) ? compactPath : fs.existsSync(fullPath) ? fullPath : null;
    if (!sourcePath) {
      return {
        conversationId,
        steps: [],
        totalSteps: 0,
        hasMoreOlder: false,
        oldestStepIndex: 0,
        latestStepIndex: -1,
      };
    }

    const rawSteps = this.#parseJsonl(sourcePath);
    const totalSteps = rawSteps.length;

    let selected;
    let hasMoreOlder = false;
    if (afterStep >= 0) {
      selected = rawSteps.filter((s) => Number(s.step_index ?? -1) > afterStep);
    } else if (beforeStep !== null && Number.isFinite(beforeStep)) {
      const earlier = rawSteps.filter((s) => Number(s.step_index ?? 0) < beforeStep);
      hasMoreOlder = earlier.length > limit;
      selected = earlier.slice(Math.max(0, earlier.length - limit));
    } else {
      hasMoreOlder = rawSteps.length > limit;
      selected = rawSteps.slice(Math.max(0, rawSteps.length - limit));
    }

    // Preserve pagination cursors across filtered internal SYSTEM steps
    const oldestStepIndex = selected[0]?.step_index ?? 0;
    const latestStepIndex = selected[selected.length - 1]?.step_index ?? afterStep;

    // Hydrate truncated fields lazily from transcript_full.jsonl only for selected steps
    const needsHydration = new Set(
      selected
        .filter(
          (s) =>
            Array.isArray(s.truncated_fields) &&
            s.truncated_fields.length > 0 &&
            (!isInternalSystemStep(s) || Boolean(extractMobileDispatchedMessage(s)))
        )
        .map((s) => s.step_index)
    );

    const fullByStep = new Map();
    if (needsHydration.size > 0 && fs.existsSync(fullPath) && sourcePath !== fullPath) {
      for (const fullStep of this.#parseJsonl(fullPath)) {
        if (needsHydration.has(fullStep.step_index)) {
          fullByStep.set(fullStep.step_index, fullStep);
        }
      }
    }

    const hydrated = selected.map((step) => {
      const full = fullByStep.get(step.step_index);
      return full ? { ...step, ...full } : step;
    });

    const visibleMerged = [];
    for (let idx = 0; idx < hydrated.length; idx++) {
      const merged = hydrated[idx];
      const mobileMsgText = extractMobileDispatchedMessage(merged);
      if (mobileMsgText) {
        let hasAdjacentUserStep = false;
        for (let off = -2; off <= 2; off++) {
          if (off === 0) continue;
          const neighbor = hydrated[idx + off];
          if (!neighbor) continue;
          const isNeighborUser = neighbor.type === "USER_INPUT" || neighbor.source === "USER_EXPLICIT";
          if (isNeighborUser && extractUserRequestText(neighbor.content || "") === mobileMsgText) {
            hasAdjacentUserStep = true;
            break;
          }
        }
        if (!hasAdjacentUserStep) {
          visibleMerged.push({
            ...merged,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            content: mobileMsgText,
          });
        }
        continue;
      }
      if (!isInternalSystemStep(merged)) {
        visibleMerged.push(merged);
      }
    }

    const normalized = visibleMerged.map((merged) => this.#normalizeStep(conversationId, merged));

    const convSummary = this.listConversations({ includeSubagents: true, limit: 300 }).find(
      (c) => c.conversationId === conversationId
    );

    return {
      conversationId,
      isRunning: convSummary?.isRunning || false,
      title: convSummary?.title || "",
      totalSteps,
      hasMoreOlder,
      oldestStepIndex,
      latestStepIndex,
      steps: normalized,
    };
  }

  #parseJsonl(filePath) {
    try {
      const text = fs.readFileSync(filePath, "utf8");
      const lines = text.split(/\r?\n/);
      const out = [];
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          out.push(JSON.parse(line));
        } catch {
          // ignore partial tail line while writer flushes
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  #extractMobileUploadNote(text) {
    const re = /\[Attached mobile media saved on PC:\s*([\s\S]*?)\]\s*$/;
    const m = String(text || "").match(re);
    if (!m) return { text: String(text || ""), media: [] };
    const media = [];
    for (const rawLine of m[1].split(/\r?\n/)) {
      const filePath = rawLine
        .replace(/^\s*-\s*/, "")
        .replace(/^\[[^\]]*\]\s*/, "")
        .trim();
      if (!filePath) continue;
      const rel = path.relative(PATHS.brainDir, filePath);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      const convDir = rel.split(path.sep)[0];
      const fileName = path.basename(filePath);
      media.push({
        mimeType: guessMimeType(fileName),
        fileName,
        url: `/api/media/${encodeURIComponent(convDir)}/${encodeURIComponent(fileName)}`,
      });
    }
    let rest = String(text).replace(re, "").trim();
    if (/^(Voice message from mobile|Attached file from mobile)$/i.test(rest)) rest = "";
    return { text: rest, media };
  }

  #normalizeStep(conversationId, s) {
    const rawContent = typeof s.content === "string" ? s.content : "";
    const isUser = s.type === "USER_INPUT" || s.source === "USER_EXPLICIT";
    let content = isUser ? extractUserRequestText(rawContent) : sanitizeAssistantText(rawContent);
    const uploadedMedia = [];
    if (isUser) {
      const parsed = this.#extractMobileUploadNote(content);
      content = parsed.text;
      uploadedMedia.push(...parsed.media);
    }
    const toolCalls = Array.isArray(s.tool_calls)
      ? s.tool_calls.map((tc) => ({
          name: tc.name || "tool",
          argsJson: tc.args ? JSON.stringify(tc.args, null, 2) : "{}",
        }))
      : [];

    const media = Array.isArray(s.media)
      ? s.media.map((m) => {
          const uri = String(m.uri || "");
          const fileName = path.basename(uri);
          return {
            mimeType: m.mime_type || "image/png",
            fileName,
            url: `/api/media/${encodeURIComponent(conversationId)}/${encodeURIComponent(fileName)}`,
          };
        })
      : [];

    return {
      stepIndex: Number(s.step_index ?? 0),
      source: s.source || "MODEL",
      type: s.type || "GENERIC",
      status: s.status || "DONE",
      createdAt: s.created_at || "",
      model: s.model || "",
      content,
      thinking: typeof s.thinking === "string" ? s.thinking : "",
      toolCalls,
      media: [...uploadedMedia, ...media],
      inputTokens: Number(s.input_tokens || 0),
      outputTokens: Number(s.output_tokens || 0),
    };
  }

  // -------------------- Artifacts, Aux, Files Changed --------------------

  listArtifacts(conversationId) {
    const dir = path.join(PATHS.brainDir, conversationId);
    if (!fs.existsSync(dir)) return [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const artifacts = [];
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      if (ent.name.endsWith(".metadata.json") || ent.name.startsWith(".")) continue;
      const fullPath = path.join(dir, ent.name);
      const stat = fs.statSync(fullPath);
      const meta = readJsonSafe(`${fullPath}.metadata.json`, {});
      const ext = path.extname(ent.name).toLowerCase();
      let kind = "file";
      if ([".md", ".markdown", ".txt"].includes(ext)) kind = "markdown";
      else if ([".html", ".htm"].includes(ext)) kind = "html";
      else if ([".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)) kind = "image";

      artifacts.push({
        name: ent.name,
        kind,
        sizeBytes: stat.size,
        updatedAt: stat.mtime.toISOString(),
        summary: meta.Summary || "",
        userFacing: meta.UserFacing !== false,
        requestFeedback: Boolean(meta.RequestFeedback),
      });
    }
    artifacts.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return artifacts;
  }

  readArtifact(conversationId, artifactName) {
    const safeName = path.basename(artifactName);
    const fullPath = path.join(PATHS.brainDir, conversationId, safeName);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) return null;
    const ext = path.extname(safeName).toLowerCase();
    const isBinary = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".pdf"].includes(ext);
    return {
      name: safeName,
      isBinary,
      mimeType: guessMimeType(safeName),
      buffer: fs.readFileSync(fullPath),
    };
  }

  resolveAnyFile(rawPath) {
    let p = String(rawPath || "").trim();
    if (!p) return null;
    if (p.startsWith("file:///")) p = fileUriToPath(p);
    p = p.replace(/#L\d+(?:-L\d+)?$/i, "");
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return null;
    const fileName = path.basename(p);
    return { path: p, fileName, mimeType: guessMimeType(fileName) };
  }

  resolveMediaFile(conversationId, fileName) {
    const safeName = path.basename(fileName);
    const candidates = [
      path.join(PATHS.brainDir, conversationId, ".system_generated", "logs", "media", safeName),
      path.join(PATHS.brainDir, conversationId, ".user_uploaded", safeName),
      path.join(PATHS.brainDir, conversationId, safeName),
      path.join(PATHS.brainDir, conversationId, "scratch", safeName),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) {
        return { path: c, mimeType: guessMimeType(safeName) };
      }
    }
    return null;
  }

  async getAuxData(conversationId, bridgePort = 47920) {
    const baseDir = path.join(PATHS.brainDir, conversationId);
    const artifacts = this.listArtifacts(conversationId);

    // Subagents from .system_generated/subagents/ + DB children
    const subagentsMap = new Map();
    const subDir = path.join(baseDir, ".system_generated", "subagents");
    if (fs.existsSync(subDir)) {
      for (const f of fs.readdirSync(subDir)) {
        if (!f.endsWith(".json")) continue;
        const data = readJsonSafe(path.join(subDir, f), null);
        if (data) {
          const id = data.conversationId || path.basename(f, ".json");
          subagentsMap.set(id, {
            conversationId: id,
            role: data.role || data.typeName || "Subagent",
            typeName: data.typeName || "",
            status: data.status || "UNKNOWN",
            createdAt: data.createdAt || "",
          });
        }
      }
    }
    for (const c of this.listConversations({ includeSubagents: true, limit: 300 })) {
      if (c.parentConversationId === conversationId && !subagentsMap.has(c.conversationId)) {
        subagentsMap.set(c.conversationId, {
          conversationId: c.conversationId,
          role: c.agentName || c.title || "Subagent",
          typeName: c.agentName || "",
          status: c.isRunning ? "RUNNING" : "IDLE",
          createdAt: c.lastModifiedTime,
        });
      }
    }

    // Background Tasks (.system_generated/tasks/*.log)
    const tasks = [];
    const tasksDir = path.join(baseDir, ".system_generated", "tasks");
    if (fs.existsSync(tasksDir)) {
      for (const f of fs.readdirSync(tasksDir)) {
        const full = path.join(tasksDir, f);
        if (!fs.statSync(full).isFile()) continue;
        const stat = fs.statSync(full);
        const content = fs.readFileSync(full, "utf8");
        tasks.push({
          name: f,
          sizeBytes: stat.size,
          updatedAt: stat.mtime.toISOString(),
          tail: content.slice(Math.max(0, content.length - 4000)),
        });
      }
      tasks.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    }

    // Terminal commands & workflows extracted from transcript tool_calls
    const transcript = this.getTranscript(conversationId, { limit: 400 });
    const terminals = [];
    const workflows = [];
    for (const step of transcript.steps) {
      for (const tc of step.toolCalls) {
        if (tc.name === "run_command") {
          let cmd = tc.argsJson;
          try {
            cmd = JSON.parse(tc.argsJson).CommandLine || cmd;
          } catch {
            // keep raw
          }
          terminals.push({
            stepIndex: step.stepIndex,
            command: cmd,
            timestamp: step.createdAt,
            status: step.status,
          });
        } else if (tc.name === "run_workflow") {
          let desc = "Dynamic workflow";
          try {
            const parsed = JSON.parse(tc.argsJson);
            desc = parsed.Description || parsed.description || desc;
          } catch {
            // keep fallback
          }
          workflows.push({
            stepIndex: step.stepIndex,
            description: String(desc),
            status: step.status || "DONE",
            timestamp: step.createdAt || "",
          });
        }
      }
    }

    // Compaction / Checkpoint markers from raw transcript
    const checkpoints = this.getConversationCheckpoints(conversationId);

    // Git files changed for conversation workspaces (include subagents/archived so subagent chats get diffs)
    const conv = this.listConversations({ includeSubagents: true, includeArchived: true, limit: 300 }).find(
      (c) => c.conversationId === conversationId
    );
    const filesChanged = await this.#getWorkspaceDiffs(conv?.workspaceUris || []);
    const swarm = this.getSwarmOverview(conversationId, conv?.parentConversationId || "");
    const sidecars = await this.listSidecars(bridgePort);

    return {
      conversationId,
      artifacts,
      subagents: Array.from(subagentsMap.values()),
      tasks,
      terminals: terminals.reverse(),
      filesChanged,
      swarm,
      workflows: workflows.reverse(),
      checkpoints: checkpoints.reverse(),
      sidecars,
    };
  }

  async listSidecars(bridgePort = 47920) {
    const specs = [];
    const seenIds = new Set();

    const addSpec = (pluginName, sidecarName, sidecarJsonPath) => {
      const cfg = readJsonSafe(sidecarJsonPath, null);
      if (!cfg) return;
      if (cfg.builtin === "schedule") return;
      if (!cfg.has_web_ui && !cfg.ui_config) return;
      const id = `${pluginName}/${sidecarName}`;
      if (seenIds.has(id)) return;
      seenIds.add(id);
      const firstView = Array.isArray(cfg.ui_config?.views) ? cfg.ui_config.views[0] : null;
      const viewPath = String(firstView?.path || "/");
      const normalizedPath = viewPath.startsWith("/") ? viewPath : `/${viewPath}`;
      specs.push({
        id,
        plugin: pluginName,
        sidecar: sidecarName,
        displayName: String(cfg.ui_config?.display_name || cfg.display_name || firstView?.title || sidecarName),
        description: String(cfg.description || ""),
        entrypoint: String(firstView?.entrypoint || "SIDECAR_UI_ENTRYPOINT_AUX_PANE"),
        uri: `sidecar://${pluginName}/${sidecarName}${normalizedPath}`,
        proxyPath: `/api/sidecars/${encodeURIComponent(pluginName)}/${encodeURIComponent(sidecarName)}${normalizedPath}`,
      });
    };

    for (const pluginsRoot of [PATHS.pluginsDir, path.join(PATHS.builtinDir, "plugins")]) {
      if (!fs.existsSync(pluginsRoot)) continue;
      for (const pEnt of fs.readdirSync(pluginsRoot, { withFileTypes: true })) {
        if (!pEnt.isDirectory()) continue;
        const scRoot = path.join(pluginsRoot, pEnt.name, "sidecars");
        if (!fs.existsSync(scRoot)) continue;
        for (const sEnt of fs.readdirSync(scRoot, { withFileTypes: true })) {
          if (!sEnt.isDirectory()) continue;
          addSpec(pEnt.name, sEnt.name, path.join(scRoot, sEnt.name, "sidecar.json"));
        }
      }
    }

    const results = await Promise.all(
      specs.map(async (spec) => {
        const target = this.resolveSidecarTarget(spec.plugin, spec.sidecar, bridgePort);
        let online = false;
        if (target) {
          try {
            const res = await fetch(`${target}/`, { signal: AbortSignal.timeout(450) });
            online = res.status < 500;
          } catch {
            online = false;
          }
        }
        return { ...spec, online };
      })
    );

    results.sort((a, b) => Number(b.online) - Number(a.online) || a.displayName.localeCompare(b.displayName));
    return results;
  }

  resolveSidecarTarget(pluginName, sidecarName, bridgePort = 47920) {
    const safePlugin = path.basename(String(pluginName || ""));
    const safeSidecar = path.basename(String(sidecarName || ""));
    if (!safePlugin || !safeSidecar) return null;
    if (safePlugin === "antigravity-mobile-sync" && safeSidecar === "mobile_sync") {
      return `http://127.0.0.1:${bridgePort}`;
    }
    const logPath = path.join(PATHS.antigravityDir, "sidecar_data", safePlugin, safeSidecar, "logs", "sidecar.log");
    if (!fs.existsSync(logPath)) return null;
    try {
      const stat = fs.statSync(logPath);
      const readLen = Math.min(stat.size, 32768);
      const fd = fs.openSync(logPath, "r");
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, Math.max(0, stat.size - readLen));
      fs.closeSync(fd);
      const tail = buf.toString("utf8");
      const matches = [...tail.matchAll(/(?:listening on|page on)\s+(?:https?:\/\/)?(?:127\.0\.0\.1|localhost):(\d{2,5})/gi)];
      if (matches.length > 0) {
        const port = matches[matches.length - 1][1];
        return `http://127.0.0.1:${port}`;
      }
    } catch {
      // ignore unreadable log
    }
    return null;
  }

  getConversationCheckpoints(conversationId) {
    const logDir = path.join(PATHS.brainDir, conversationId, ".system_generated", "logs");
    const compactPath = path.join(logDir, "transcript.jsonl");
    if (!fs.existsSync(compactPath)) return [];
    const out = [];
    for (const step of this.#parseJsonl(compactPath)) {
      if (String(step.type || "").toUpperCase() === "CHECKPOINT") {
        const text = sanitizeAssistantText(step.content || "");
        out.push({
          stepIndex: Number(step.step_index ?? 0),
          summary: text.slice(0, 240) || "Context checkpoint",
          timestamp: step.created_at || "",
        });
      }
    }
    return out;
  }

  getSwarmOverview(conversationId, parentHint = "") {
    if (!conversationId) return null;
    const candidates = [conversationId];
    if (parentHint && parentHint !== conversationId) candidates.push(parentHint);
    else {
      const conv = this.listConversations({ includeSubagents: true, includeArchived: true, limit: 300 }).find(
        (c) => c.conversationId === conversationId
      );
      if (conv?.parentConversationId && conv.parentConversationId !== conversationId) {
        candidates.push(conv.parentConversationId);
      }
    }

    let coordinatorConvId = "";
    let swarmDir = "";
    for (const cid of candidates) {
      const candidateDir = path.join(PATHS.brainDir, cid, ".system_generated", "swarm");
      if (fs.existsSync(path.join(candidateDir, "members.json")) || fs.existsSync(path.join(candidateDir, "board.jsonl"))) {
        coordinatorConvId = cid;
        swarmDir = candidateDir;
        break;
      }
    }
    if (!swarmDir) return null;

    const swarmMeta = readJsonSafe(path.join(swarmDir, "swarm.json"), {});
    const membersData = readJsonSafe(path.join(swarmDir, "members.json"), {});
    const planData = readJsonSafe(path.join(swarmDir, "plan.json"), null);
    const rawBoard = this.#parseJsonl(path.join(swarmDir, "board.jsonl"));
    const planTasks = planData?.tasks && typeof planData.tasks === "object" ? planData.tasks : {};

    const members = Object.entries(membersData?.members || {}).map(([name, m]) => {
      const state = m?.killed
        ? "killed"
        : m?.wake_mode === "working"
          ? "working"
          : m?.phase === "STOPPED" || m?.desired_state === "STOPPED"
            ? "stopped"
            : "waiting";
      return {
        name,
        conversationId: String(m?.conversation_id || ""),
        role: String(m?.role || "worker"),
        state,
        model: String(m?.applied_model || m?.model || ""),
        workspaceMode: String(m?.workspace_mode || "inherit"),
        taskSummary: String(planTasks[name] || ""),
      };
    });

    const threads = Array.isArray(planData?.threads)
      ? planData.threads.map((t) => ({
          id: String(t?.id || ""),
          title: String(t?.title || ""),
          goal: String(t?.goal || ""),
          tasks: Array.isArray(t?.tasks) ? t.tasks.map((x) => String(x)) : [],
        }))
      : [];

    const recentMessages = rawBoard.slice(Math.max(0, rawBoard.length - 120)).map((m) => ({
      seq: Number(m?.seq ?? 0),
      agent: String(m?.agent || "system"),
      text: String(m?.text || ""),
      time: String(m?.time || ""),
      kind: String(m?.kind || ""),
    }));

    const screenshots = [];
    const seenShotPaths = new Set();
    for (const m of rawBoard) {
      const txt = String(m?.text || "");
      for (const line of txt.split(/\r?\n/)) {
        const sm = line.match(/^Screenshot:\s*([^|\r\n]+?)(?:\s*\|\s*(.+))?$/i);
        if (!sm) continue;
        const rawPath = sm[1].trim();
        if (!rawPath || seenShotPaths.has(rawPath)) continue;
        const resolved = this.resolveAnyFile(rawPath);
        if (!resolved) continue;
        seenShotPaths.add(rawPath);
        screenshots.push({
          fileName: resolved.fileName,
          caption: (sm[2] || resolved.fileName).trim(),
          agent: String(m?.agent || ""),
          seq: Number(m?.seq ?? 0),
          url: `/api/file?path=${encodeURIComponent(resolved.path)}`,
        });
      }
    }

    return {
      swarmId: String(swarmMeta?.swarm_id || coordinatorConvId),
      title: String(membersData?.title || planData?.goal?.title || "Swarm"),
      goal: planData?.goal
        ? {
            title: String(planData.goal.title || ""),
            line: String(planData.goal.line || ""),
          }
        : null,
      members,
      threads,
      messages: recentMessages,
      screenshots: screenshots.slice(-24),
      isCoordinator: coordinatorConvId === conversationId,
      coordinatorConversationId: coordinatorConvId,
    };
  }

  readTaskLog(conversationId, logName) {
    const safe = path.basename(logName);
    const full = path.join(PATHS.brainDir, conversationId, ".system_generated", "tasks", safe);
    if (!fs.existsSync(full)) return null;
    return fs.readFileSync(full, "utf8");
  }

  async #getWorkspaceDiffs(workspaceUris) {
    const diffs = [];
    for (const uri of workspaceUris.slice(0, 3)) {
      const dir = fileUriToPath(uri);
      if (!dir || !fs.existsSync(dir)) continue;
      try {
        const { stdout: statusOut } = await execFileAsync("git", ["-C", dir, "status", "--porcelain"], {
          timeout: 3000,
        });
        for (const line of statusOut.split(/\r?\n/)) {
          if (!line.trim()) continue;
          const status = line.slice(0, 2).trim();
          const file = line.slice(3).trim();
          let patch = "";
          try {
            const { stdout: diffOut } = await execFileAsync("git", ["-C", dir, "diff", "--", file], {
              timeout: 2500,
            });
            patch = diffOut.slice(0, 8000);
          } catch {
            // untracked or binary
          }
          diffs.push({ workspace: dir, file, status, diff: patch });
        }
      } catch {
        // not a git repo
      }
    }
    return diffs;
  }

  // -------------------- Projects, Customizations, Settings, Mentions --------------------

  listProjects(options = {}) {
    const { localOnly = false } = options;
    const projects = [];
    if (fs.existsSync(PATHS.projectsDir)) {
      for (const f of fs.readdirSync(PATHS.projectsDir)) {
        if (!f.endsWith(".json")) continue;
        const p = readJsonSafe(path.join(PATHS.projectsDir, f), null);
        if (p) {
          projects.push({
            id: p.id || path.basename(f, ".json"),
            name: p.name || p.id,
            settings: p.settings || {},
            permissionGrants: p.permissionGrants || {},
            sidecarId: p.sidecar?.sidecarId || "",
            sourceHost: os.hostname(),
            peerId: "",
          });
        }
      }
    }
    if (!localOnly) {
      for (const peer of this.peers) {
        const cache = this.#readPeerCache(peer.peerId);
        for (const pp of cache.projects || []) {
          projects.push({
            ...pp,
            id: `peer:${peer.peerId}:${pp.id}`,
            sourceHost: peer.name,
            peerId: peer.peerId,
          });
        }
      }
    }
    return projects;
  }

  listCustomizations() {
    const plugins = [];
    for (const [rootDir, scope] of [
      [PATHS.pluginsDir, "user"],
      [path.join(PATHS.builtinDir, "plugins"), "builtin"],
    ]) {
      if (!fs.existsSync(rootDir)) continue;
      for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const pJson = readJsonSafe(path.join(rootDir, ent.name, "plugin.json"), null);
        if (pJson) {
          plugins.push({
            dir: ent.name,
            name: pJson.name || ent.name,
            displayName: pJson.displayName || pJson.name || ent.name,
            description: pJson.description || "",
            scope,
          });
        }
      }
    }

    const skills = [];
    const scanSkills = (dir, scope) => {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const skillMd = path.join(dir, ent.name, "SKILL.md");
        if (!fs.existsSync(skillMd)) continue;
        const fm = parseSkillFrontmatter(fs.readFileSync(skillMd, "utf8"));
        const disableSlash = String(fm["disable-slash-command"] || "").toLowerCase() === "true";
        skills.push({
          name: fm.name || ent.name,
          description: fm.description || "",
          scope,
          path: skillMd,
          slashEnabled: !disableSlash,
        });
      }
    };
    scanSkills(PATHS.skillsDir, "user");
    scanSkills(path.join(PATHS.builtinDir, "skills"), "builtin");
    for (const pl of plugins) {
      const root = pl.scope === "builtin" ? path.join(PATHS.builtinDir, "plugins", pl.dir, "skills") : path.join(PATHS.pluginsDir, pl.dir, "skills");
      scanSkills(root, `plugin:${pl.name}`);
    }

    const rules = [];
    for (const candidate of [
      path.join(PATHS.configDir, "GEMINI.md"),
      path.join(PATHS.configDir, "AGENTS.md"),
      path.join(PATHS.configDir, "rules"),
    ]) {
      if (fs.existsSync(candidate)) {
        const st = fs.statSync(candidate);
        if (st.isFile()) {
          rules.push({ name: path.basename(candidate), path: candidate, preview: fs.readFileSync(candidate, "utf8").slice(0, 500) });
        } else if (st.isDirectory()) {
          for (const rf of fs.readdirSync(candidate)) {
            const rp = path.join(candidate, rf);
            if (fs.statSync(rp).isFile()) {
              rules.push({ name: rf, path: rp, preview: fs.readFileSync(rp, "utf8").slice(0, 500) });
            }
          }
        }
      }
    }

    const mcpConfig = readJsonSafe(PATHS.mcpConfigJson, { mcpServers: {} });
    const mcpServers = Object.entries(mcpConfig.mcpServers || {}).map(([name, cfg]) => ({
      name,
      transport: cfg.url || cfg.serverUrl ? "http" : "stdio",
      target: cfg.url || cfg.serverUrl || `${cfg.command || ""} ${(cfg.args || []).join(" ")}`.trim(),
      scope: "global",
    }));

    const hooks = [];
    const scanHooksFile = (filePath, scope) => {
      if (!fs.existsSync(filePath)) return;
      const raw = readJsonSafe(filePath, null);
      const hookMap = raw?.hooks && typeof raw.hooks === "object" ? raw.hooks : raw;
      if (!hookMap || typeof hookMap !== "object") return;
      for (const [eventName, entries] of Object.entries(hookMap)) {
        const list = Array.isArray(entries) ? entries : [entries];
        for (const entry of list) {
          const cmd =
            entry?.command ||
            entry?.hooks?.[0]?.command ||
            entry?.matcher ||
            "hook";
          hooks.push({
            event: eventName,
            command: String(cmd),
            scope,
            path: filePath,
          });
        }
      }
    };
    scanHooksFile(path.join(PATHS.configDir, "hooks.json"), "global");
    for (const pl of plugins) {
      const pDir = pl.scope === "builtin"
        ? path.join(PATHS.builtinDir, "plugins", pl.dir)
        : path.join(PATHS.pluginsDir, pl.dir);
      scanHooksFile(path.join(pDir, "hooks.json"), `plugin:${pl.name}`);
      scanHooksFile(path.join(pDir, "hooks", "hooks.json"), `plugin:${pl.name}`);
    }

    return { plugins, skills, rules, mcpServers, hooks };
  }

  getUsageSummary() {
    const now = Date.now();
    if (this._usageCache && now - this._usageCache.ts < 10000) {
      return this._usageCache.value;
    }

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayMs = startOfToday.getTime();
    const sevenDaysMs = now - 7 * 24 * 60 * 60 * 1000;
    const fiveHoursMs = now - 5 * 60 * 60 * 1000;

    const makeWindow = () => ({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      requests: 0,
      conversations: 0,
    });

    const today = makeWindow();
    const last7Days = makeWindow();
    const allTime = makeWindow();
    const byModelMap = new Map();
    const seenModelSet = new Set();

    const quotaBudgets = {
      gemini_hydrogen: { label: "Gemini 4 Hydrogen", maxTokens5h: 25_000_000, maxReq5h: 260, maxTokens7d: 140_000_000 },
      gemini_pro: { label: "Gemini 4 Pro / Orchestrator", maxTokens5h: 12_000_000, maxReq5h: 120, maxTokens7d: 70_000_000 },
      gemini_flash: { label: "Gemini 3.8 Flash", maxTokens5h: 30_000_000, maxReq5h: 320, maxTokens7d: 180_000_000 },
      claude_gpt: { label: "Claude 5.5 & GPT-OSS", maxTokens5h: 8_000_000, maxReq5h: 80, maxTokens7d: 45_000_000 },
    };
    const quotaStats = {};
    for (const qKey of Object.keys(quotaBudgets)) {
      quotaStats[qKey] = {
        tokens5h: 0,
        requests5h: 0,
        tokens7d: 0,
        requests7d: 0,
        earliest5hTs: 0,
        hitLimitRecently: false,
      };
    }

    let activeModel = "";
    let activeModelTs = 0;

    if (fs.existsSync(PATHS.brainDir)) {
      const dirs = fs.readdirSync(PATHS.brainDir, { withFileTypes: true });
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const tPath = path.join(PATHS.brainDir, d.name, ".system_generated", "logs", "transcript.jsonl");
        if (!fs.existsSync(tPath)) continue;

        let convHasToday = false;
        let convHas7d = false;
        let convHasAny = false;
        let lastConvModel = "";

        try {
          const lines = fs.readFileSync(tPath, "utf8").split(/\r?\n/);
          for (const line of lines) {
            if (!line.trim()) continue;
            let obj;
            try {
              obj = JSON.parse(line);
            } catch {
              continue;
            }
            const modelId = String(obj.model || "").trim();
            const inTok = Number(obj.input_tokens || 0);
            const outTok = Number(obj.output_tokens || 0);
            const totTok = inTok + outTok;
            const ts = obj.created_at ? Date.parse(obj.created_at) : 0;

            if (modelId) {
              lastConvModel = modelId;
              seenModelSet.add(modelId);
              if (ts >= activeModelTs) {
                activeModelTs = ts;
                activeModel = modelId;
              }
            }

            // Detect real backend quota/rate-limit errors in the last 5h window
            const stepType = String(obj.type || "").toUpperCase();
            if (
              (stepType === "ERROR_MESSAGE" || stepType === "SYSTEM_MESSAGE") &&
              ts >= fiveHoursMs &&
              /quota|rate.?limit|limit reached|exhausted|too many requests|429/i.test(String(obj.content || ""))
            ) {
              const targetGroup = getQuotaGroupForModel(modelId || lastConvModel);
              if (quotaStats[targetGroup]) {
                quotaStats[targetGroup].hitLimitRecently = true;
              }
            }

            if (obj.source === "MODEL" || totTok > 0) {
              convHasAny = true;
              allTime.inputTokens += inTok;
              allTime.outputTokens += outTok;
              allTime.totalTokens += totTok;
              allTime.requests += 1;

              if (ts >= sevenDaysMs) {
                convHas7d = true;
                last7Days.inputTokens += inTok;
                last7Days.outputTokens += outTok;
                last7Days.totalTokens += totTok;
                last7Days.requests += 1;
              }
              if (ts >= todayMs) {
                convHasToday = true;
                today.inputTokens += inTok;
                today.outputTokens += outTok;
                today.totalTokens += totTok;
                today.requests += 1;
              }

              const qGroup = getQuotaGroupForModel(modelId);
              const qs = quotaStats[qGroup];
              if (qs) {
                if (ts >= sevenDaysMs) {
                  qs.tokens7d += totTok;
                  qs.requests7d += 1;
                }
                if (ts >= fiveHoursMs) {
                  qs.tokens5h += totTok;
                  qs.requests5h += 1;
                  if (ts > 0 && (qs.earliest5hTs === 0 || ts < qs.earliest5hTs)) {
                    qs.earliest5hTs = ts;
                  }
                }
              }
            }

            if (modelId && (totTok > 0 || obj.source === "MODEL")) {
              const prev = byModelMap.get(modelId) || {
                modelId,
                label: formatModelLabel(modelId),
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
                requests: 0,
              };
              prev.inputTokens += inTok;
              prev.outputTokens += outTok;
              prev.totalTokens += totTok;
              prev.requests += 1;
              byModelMap.set(modelId, prev);
            }
          }
        } catch {
          // ignore unreadable log
        }

        if (convHasAny) allTime.conversations += 1;
        if (convHas7d) last7Days.conversations += 1;
        if (convHasToday) today.conversations += 1;
      }
    }

    const totalAll = Math.max(1, allTime.totalTokens);
    const byModel = Array.from(byModelMap.values())
      .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests)
      .map((item) => ({
        ...item,
        sharePercent: Math.round((item.totalTokens / totalAll) * 100),
      }));

    const quotas = Object.entries(quotaBudgets).map(([quotaGroup, budget]) => {
      const qs = quotaStats[quotaGroup];
      const pct5hTok = qs.tokens5h / budget.maxTokens5h;
      const pct5hReq = qs.requests5h / budget.maxReq5h;
      const pct7dTok = qs.tokens7d / budget.maxTokens7d;
      const usedRatio = Math.max(pct5hTok, pct5hReq, pct7dTok);
      const remainingPercent = qs.hitLimitRecently
        ? 0
        : Math.max(5, Math.min(100, Math.round((1 - Math.min(0.95, usedRatio)) * 100)));
      const status = qs.hitLimitRecently || remainingPercent === 0
        ? "exhausted"
        : remainingPercent <= 25
          ? "low"
          : remainingPercent <= 55
            ? "moderate"
            : "plenty";
      const resetInMinutes = qs.earliest5hTs > 0
        ? Math.max(1, Math.ceil((qs.earliest5hTs + 5 * 60 * 60 * 1000 - now) / 60_000))
        : 0;
      return {
        quotaGroup,
        label: budget.label,
        remainingPercent,
        status,
        tokens5h: qs.tokens5h,
        requests5h: qs.requests5h,
        tokens7d: qs.tokens7d,
        resetInMinutes,
        hitLimitRecently: qs.hitLimitRecently,
        isEstimate: true,
      };
    });

    const cfg = readJsonSafe(PATHS.configJson, {});
    const value = {
      today,
      last7Days,
      allTime,
      activeModel: activeModel ? formatModelLabel(activeModel) : "Gemini 4 Hydrogen (High)",
      useAiCredits: Boolean(cfg.userSettings?.useAiCredits),
      byModel,
      quotas: [],
      seenModelIds: Array.from(seenModelSet),
      updatedAt: new Date().toISOString(),
    };
    this._usageCache = { ts: now, value };
    return value;
  }

  getGlobalSettings() {
    const cfg = readJsonSafe(PATHS.configJson, {});
    const usage = this.getUsageSummary();
    const baseModels = [
      { id: "auto", familyId: "auto", label: "Auto", subtitle: "Automatically routes prompts to the ideal Antigravity model", group: "Auto", badge: "", thinkingLevels: [], defaultLevel: "", quotaGroup: "gemini_hydrogen" },
      { id: "gemini-4-neon-medium", familyId: "gemini-4-neon", label: "Gemini 4 Neon", subtitle: "Flagship deep reasoning & coding architecture with 512K context", group: "Gemini 4", badge: "", thinkingLevels: ["low", "medium", "high", "xhigh"], defaultLevel: "medium", quotaGroup: "gemini_pro" },
      { id: "gemini-4-carbon-high", familyId: "gemini-4-carbon", label: "Gemini 4 Carbon", subtitle: "High-precision systems & software engineering reasoning model", group: "Gemini 4", badge: "", thinkingLevels: ["low", "medium", "high"], defaultLevel: "high", quotaGroup: "gemini_pro" },
      { id: "gemini-4-argon-medium", familyId: "gemini-4-argon", label: "Gemini 4 Argon", subtitle: "Fast high-throughput Gemini 4 reasoning tier", group: "Gemini 4", badge: "", thinkingLevels: ["low", "medium", "high"], defaultLevel: "medium", quotaGroup: "gemini_pro" },
      { id: "gemini-4-hydrogen-high", familyId: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", subtitle: "Fast everyday agentic model included across all plans", group: "Gemini 4", badge: "Default", thinkingLevels: ["low", "medium", "high", "xhigh"], defaultLevel: "high", quotaGroup: "gemini_hydrogen" },
      { id: "gemini-pro-orchestrator-neon", familyId: "orchestrator", label: "Orchestrator (Neon)", subtitle: "Pairs Gemini 4 Neon planner with fast executor workers", group: "Orchestrators", badge: "Neon", thinkingLevels: ["low", "medium", "high", "xhigh"], defaultLevel: "high", quotaGroup: "gemini_pro" },
      { id: "gemini-pro-orchestrator-carbon", familyId: "orchestrator", label: "Orchestrator (Carbon)", subtitle: "Pairs Gemini 4 Carbon planner with fast executor workers", group: "Orchestrators", badge: "Carbon", thinkingLevels: ["low", "medium", "high"], defaultLevel: "high", quotaGroup: "gemini_pro" },
      { id: "gemini-pro-orchestrator-argon", familyId: "orchestrator", label: "Orchestrator (Argon)", subtitle: "Pairs Gemini 4 Argon planner with fast executor workers", group: "Orchestrators", badge: "Argon", thinkingLevels: ["low", "medium", "high"], defaultLevel: "medium", quotaGroup: "gemini_pro" },
      { id: "claude-opus-5-5-orchestrator", familyId: "orchestrator", label: "Opus Orchestrator", subtitle: "Pairs Claude Opus 5.5 planner with fast executor workers", group: "Orchestrators", badge: "Opus", thinkingLevels: ["low", "medium", "high"], defaultLevel: "high", quotaGroup: "claude_gpt" },
      { id: "gemini-3-8-flash-medium", familyId: "gemini-3-8-flash", label: "Gemini 3.8 Flash", subtitle: "Ultra-low latency Flash model with balanced reasoning", group: "Gemini 3.8", badge: "Medium", thinkingLevels: ["low", "medium", "high"], defaultLevel: "medium", quotaGroup: "gemini_flash" },
      { id: "claude-opus-5-5-high", familyId: "claude-opus-5-5", label: "Claude Opus 5.5", subtitle: "Anthropic frontier intelligence for deep analysis & coding", group: "Claude", badge: "", thinkingLevels: ["low", "medium", "high"], defaultLevel: "high", quotaGroup: "claude_gpt" },
      { id: "claude-sonnet-5-5-high", familyId: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", subtitle: "Fast everyday Claude 5.5 coding and tool execution", group: "Claude", badge: "", thinkingLevels: ["low", "medium", "high"], defaultLevel: "high", quotaGroup: "claude_gpt" },
      { id: "gpt-oss-120b-medium", familyId: "gpt-oss-120b", label: "GPT-OSS-120B", subtitle: "Open-weights 120B reasoning model", group: "Other", badge: "Medium", thinkingLevels: ["medium"], defaultLevel: "medium", quotaGroup: "claude_gpt" },
    ];

    const coveredFamilies = new Set([
      "auto",
      "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh",
      "gemini-4-carbon-low", "gemini-4-carbon-medium", "gemini-4-carbon-high",
      "gemini-4-argon-low", "gemini-4-argon-medium", "gemini-4-argon-high",
      "gemini-4-hydrogen-low", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh",
      "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator-carbon", "gemini-pro-orchestrator-argon",
      "gemini-pro-orchestrator", "gemini-pro-orchestrator-hydrogen", "claude-opus-5-5-orchestrator",
      "gemini-3-8-flash-low", "gemini-3-8-flash-medium", "gemini-3-8-flash-high",
      "claude-opus-5-5", "claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high",
      "claude-sonnet-5-5", "claude-sonnet-5-5-low", "claude-sonnet-5-5-medium", "claude-sonnet-5-5-high",
      "gpt-oss-120b-medium",
    ]);

    for (const rawId of usage.seenModelIds || []) {
      const lower = rawId.toLowerCase();
      if (coveredFamilies.has(lower)) continue;
      coveredFamilies.add(lower);
      const group = lower.includes("orchestrator") || lower.includes("worker")
        ? "Orchestrators"
        : lower.includes("claude")
          ? "Claude"
          : lower.includes("gemini-4") || lower.includes("3-8") || lower.includes("hydrogen") || lower.includes("neon") || lower.includes("carbon") || lower.includes("argon")
            ? "Gemini 4"
            : "Other";
      baseModels.push({
        id: rawId,
        familyId: rawId,
        label: formatModelLabel(rawId),
        subtitle: "Synced dynamically from your PC Antigravity history",
        group,
        badge: "PC",
        thinkingLevels: [],
        defaultLevel: "",
        quotaGroup: getQuotaGroupForModel(rawId),
      });
    }

    const custom = this.listCustomizations();
    const builtinSlashes = [
      { command: "/plan", description: "Careful step-by-step planning before execution" },
      { command: "/goal", description: "Thorough long-running execution until goal is met" },
      { command: "/boost", description: "Deep thinking and multi-perspective verification" },
      { command: "/swarm", description: "Run a parallel multi-agent swarm with a shared board" },
      { command: "/teamwork", description: "Coordinate a swarm of autonomous agents" },
      { command: "/grill-me", description: "Interactive alignment interview for design decisions" },
      { command: "/automation", description: "Interactive guide to create a scheduled cron automation" },
      { command: "/schedule", description: "Create recurring cron or one-time delayed timer" },
      { command: "/plugin", description: "Manage, install, enable, or create Antigravity plugins" },
      { command: "/run-workflow", description: "Orchestrate parallel or staged agents with a workflow" },
      { command: "/browser", description: "Delegate web browsing & live UI interaction" },
      { command: "/compact", description: "Summarize context to free up window space" },
      { command: "/learn", description: "Persist behavioral rule or workflow for future tasks" },
    ];
    const seenSlashes = new Set(builtinSlashes.map((s) => s.command.toLowerCase()));
    const dynamicSlashes = [];
    for (const sk of custom.skills || []) {
      if (sk.slashEnabled === false) continue;
      const cmd = `/${String(sk.name || "").trim()}`;
      if (cmd.length <= 1 || seenSlashes.has(cmd.toLowerCase())) continue;
      seenSlashes.add(cmd.toLowerCase());
      dynamicSlashes.push({
        command: cmd,
        description: String(sk.description || `${sk.scope} skill`).slice(0, 140),
      });
    }

    return {
      userSettings: cfg.userSettings || {},
      availableModels: baseModels,
      usage,
      slashCommands: [...builtinSlashes, ...dynamicSlashes],
      bridgeSettings: {
        remoteToolApprovalEnabled: Boolean(this.state.remoteToolApprovalEnabled),
        autoApproveRemainingSec: Math.max(0, Math.floor((this.state.autoApproveUntil - Date.now()) / 1000)),
      },
    };
  }

  getMentions(workspacePath = "", query = "") {
    const q = query.toLowerCase();
    const items = [];
    const custom = this.listCustomizations();
    for (const s of custom.skills.slice(0, 30)) {
      if (!q || s.name.toLowerCase().includes(q)) {
        items.push({ kind: "skill", label: `@${s.name}`, subtitle: s.description.slice(0, 60), value: `@${s.name}` });
      }
    }
    for (const m of custom.mcpServers) {
      if (!q || m.name.toLowerCase().includes(q)) {
        items.push({ kind: "mcp", label: `@mcp:${m.name}`, subtitle: m.target, value: `@${m.name}` });
      }
    }
    for (const c of this.listConversations({ limit: 15 })) {
      if (!q || c.title.toLowerCase().includes(q)) {
        items.push({ kind: "conversation", label: c.title, subtitle: c.conversationId.slice(0, 8), value: c.conversationId });
      }
    }
    const wsDir = workspacePath && fs.existsSync(workspacePath) ? workspacePath : PATHS.antigravityDir;
    try {
      const entries = fs.readdirSync(wsDir, { withFileTypes: true }).slice(0, 40);
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        if (!q || e.name.toLowerCase().includes(q)) {
          items.push({
            kind: e.isDirectory() ? "folder" : "file",
            label: e.name,
            subtitle: wsDir,
            value: path.join(wsDir, e.name),
          });
        }
      }
    } catch {
      // ignore
    }
    return items.slice(0, 30);
  }

  // -------------------- Schedules & Offline Mobile Chat Sync --------------------

  listSchedules() {
    const bridgeItems = this.schedules.map((s) => ({
      ...s,
      source: s.source || "bridge",
      reuseConversation: Boolean(s.reuseConversation),
      runCount: Number(s.runCount || 0),
      lastError: String(s.lastError || ""),
    }));
    const sidecarItems = this.#readDesktopScheduleSidecars();
    return [...sidecarItems, ...bridgeItems];
  }

  #readDesktopScheduleSidecars() {
    if (!fs.existsSync(PATHS.sidecarsDir)) return [];
    const out = [];
    try {
      for (const ent of fs.readdirSync(PATHS.sidecarsDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const jsonPath = path.join(PATHS.sidecarsDir, ent.name, "sidecar.json");
        const cfg = readJsonSafe(jsonPath, null);
        if (!cfg || cfg.builtin !== "schedule") continue;
        const args = Array.isArray(cfg.args) ? cfg.args.map(String) : [];
        const cronExpr = args[0] || "";
        const reuseConversation = args.includes("--reuse-conversation");
        const dashIdx = args.indexOf("--");
        const prompt = dashIdx >= 0 && dashIdx + 1 < args.length
          ? args.slice(dashIdx + 1).join(" ")
          : args[args.length - 1] || "";
        const stat = fs.statSync(jsonPath);
        out.push({
          id: `sidecar:${ent.name}`,
          title: String(cfg.display_name || ent.name),
          prompt,
          cronExpression: cronExpr,
          durationSeconds: 0,
          enabled: cfg.disabled !== true,
          createdAt: stat.birthtime?.toISOString?.() || stat.mtime.toISOString(),
          lastRunAt: "",
          source: "desktop_sidecar",
          reuseConversation,
          runCount: 0,
          lastError: "",
        });
      }
    } catch {
      // ignore unreadable sidecar dir
    }
    return out;
  }

  createSchedule(input) {
    const item = {
      id: crypto.randomUUID(),
      title: String(input.title || "Scheduled Task").slice(0, 120),
      prompt: String(input.prompt || ""),
      cronExpression: String(input.cronExpression || ""),
      durationSeconds: Number(input.durationSeconds || 0),
      enabled: input.enabled !== false,
      reuseConversation: Boolean(input.reuseConversation),
      source: "bridge",
      createdAt: new Date().toISOString(),
      lastRunAt: "",
      lastConversationId: "",
      runCount: 0,
      lastError: "",
    };
    this.schedules.unshift(item);
    writeJsonAtomic(STATE_FILES.schedules, this.schedules);
    this.pushEvent("schedule_created", item.title);
    return item;
  }

  updateSchedule(id, patch) {
    if (String(id).startsWith("sidecar:")) {
      const dirName = path.basename(String(id).slice("sidecar:".length));
      const jsonPath = path.join(PATHS.sidecarsDir, dirName, "sidecar.json");
      const cfg = readJsonSafe(jsonPath, null);
      if (!cfg) return null;
      if (typeof patch.enabled === "boolean") cfg.disabled = !patch.enabled;
      if (typeof patch.title === "string") cfg.display_name = patch.title;
      writeJsonAtomic(jsonPath, cfg);
      return this.listSchedules().find((s) => s.id === id) || null;
    }
    const item = this.schedules.find((s) => s.id === id);
    if (!item) return null;
    if (typeof patch.enabled === "boolean") item.enabled = patch.enabled;
    if (typeof patch.title === "string") item.title = patch.title;
    if (typeof patch.prompt === "string") item.prompt = patch.prompt;
    writeJsonAtomic(STATE_FILES.schedules, this.schedules);
    return item;
  }

  deleteSchedule(id) {
    if (String(id).startsWith("sidecar:")) {
      const dirName = path.basename(String(id).slice("sidecar:".length));
      const dirPath = path.join(PATHS.sidecarsDir, dirName);
      if (!fs.existsSync(dirPath)) return false;
      fs.rmSync(dirPath, { recursive: true, force: true });
      return true;
    }
    const idx = this.schedules.findIndex((s) => s.id === id);
    if (idx === -1) return false;
    this.schedules.splice(idx, 1);
    writeJsonAtomic(STATE_FILES.schedules, this.schedules);
    return true;
  }

  async runScheduleNow(id) {
    const sched = this.listSchedules().find((s) => s.id === id);
    if (!sched) return null;
    const prompt = String(sched.prompt || sched.title || "").trim();
    if (!prompt) throw new Error("Schedule has empty prompt");
    let result;
    if (sched.reuseConversation && sched.lastConversationId) {
      result = await this.sendDesktopMessage(sched.lastConversationId, { prompt });
    } else {
      result = await this.createDesktopConversation({
        prompt,
        title: sched.title,
      });
    }
    const bridgeItem = this.schedules.find((s) => s.id === id);
    if (bridgeItem) {
      bridgeItem.lastRunAt = new Date().toISOString();
      bridgeItem.runCount = Number(bridgeItem.runCount || 0) + 1;
      bridgeItem.lastError = "";
      if (result?.conversationId) bridgeItem.lastConversationId = result.conversationId;
      writeJsonAtomic(STATE_FILES.schedules, this.schedules);
    }
    this.pushEvent("schedule_triggered", `Ran ${sched.title}`);
    return { ok: true, schedule: bridgeItem || sched, conversationId: result?.conversationId || null };
  }

  async tickDueSchedules() {
    const now = new Date();
    const nowMs = now.getTime();
    for (const s of this.schedules) {
      if (!s.enabled || !s.prompt) continue;
      const lastMs = s.lastRunAt ? Date.parse(s.lastRunAt) : 0;
      let due = false;
      if (Number(s.durationSeconds || 0) > 0) {
        const intervalMs = Math.max(60_000, Number(s.durationSeconds) * 1000);
        const anchorMs = lastMs || Date.parse(s.createdAt || 0) || nowMs;
        if (nowMs - anchorMs >= intervalMs) due = true;
      } else if (s.cronExpression && isSimpleCronDueNow(s.cronExpression, now, lastMs)) {
        due = true;
      }
      if (due) {
        try {
          await this.runScheduleNow(s.id);
        } catch (err) {
          s.lastRunAt = now.toISOString();
          s.lastError = String(err?.message || "Run failed").slice(0, 160);
          writeJsonAtomic(STATE_FILES.schedules, this.schedules);
        }
      }
    }
  }

  syncMobileChats(chats = []) {
    let count = 0;
    for (const c of chats) {
      if (!c || !c.conversationId) continue;
      this.mobileChats[c.conversationId] = c;
      count++;
    }
    writeJsonAtomic(STATE_FILES.mobileChats, this.mobileChats);
    if (count > 0) this.pushEvent("mobile_chats_synced", `Synced ${count} mobile chat(s)`);
    return { synced: count };
  }

  // -------------------- AgentAPI Dispatch --------------------

  saveUploadedMedia(conversationId, attachments = []) {
    if (!Array.isArray(attachments) || attachments.length === 0) return [];
    const targetDir = path.join(PATHS.brainDir, conversationId || "uploads", ".user_uploaded");
    fs.mkdirSync(targetDir, { recursive: true });
    const savedItems = [];
    for (const att of attachments) {
      if (!att?.base64) continue;
      const safeName = path.basename(att.fileName || `upload_${Date.now()}.bin`).replace(/[^a-zA-Z0-9._-]/g, "_");
      const outPath = path.join(targetDir, `${Date.now()}_${safeName}`);
      fs.writeFileSync(outPath, Buffer.from(att.base64, "base64"));
      savedItems.push({ path: outPath, mimeType: String(att.mimeType || "") });
    }
    return savedItems;
  }

  #formatUploadedAttachmentsNote(savedItems = []) {
    if (!Array.isArray(savedItems) || savedItems.length === 0) return "";
    const lines = savedItems.map((item) => {
      if (item.mimeType.startsWith("audio/") || /\.(m4a|mp3|wav|ogg|aac)$/i.test(item.path)) {
        return `- [Voice audio recording saved on PC] ${item.path}`;
      }
      return `- ${item.path}`;
    });
    return `\n\n[Attached mobile media saved on PC:\n${lines.join("\n")}]`;
  }

  async createDesktopConversation({ prompt, model, title, attachments, projectId }) {
    const uploadedItems = this.saveUploadedMedia("pending_mobile", attachments);
    let finalPrompt = String(prompt || "").trim();
    finalPrompt += this.#formatUploadedAttachmentsNote(uploadedItems);

    const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS || "";
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
    const [resolvedModel, resolvedEffort] = String(model || "").split(":");
    if (lsAddr && csrf) {
      try {
        const bodyObj = {
          prompt: finalPrompt ? [{ text: finalPrompt }] : [],
        };
        if (title) bodyObj.title = String(title).slice(0, 120);
        if (resolvedModel && resolvedModel !== "auto") bodyObj.model = resolvedModel;
        if (projectId && projectId !== "all" && !String(projectId).startsWith("peer:") && projectId !== "outside-of-project") {
          bodyObj.projectId = projectId;
        }
        const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/CreateConversation`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": csrf,
          },
          body: JSON.stringify(bodyObj),
          signal: AbortSignal.timeout(10000),
        });
        if (res.ok) {
          const data = await res.json();
          const convId = data?.conversation?.id || data?.conversationId || null;
          if (convId) {
            this.pushEvent("conversation_started", title || finalPrompt.slice(0, 60));
            return {
              ok: true,
              conversationId: convId,
              via: "conversation_service",
              rawOutput: convId,
            };
          }
        }
      } catch {
        // fall through to agentapi fallback
      }
    }

    const args = ["new-conversation"];
    if (resolvedModel && resolvedModel !== "auto") args.push(`--model=${resolvedModel}`);
    if (title) args.push(`--title=${title}`);
    args.push(finalPrompt);

    const result = await this.#runAgentApi(args);
    this.pushEvent("conversation_started", title || finalPrompt.slice(0, 60));
    return result;
  }

  async cancelConversation(conversationId) {
    const cid = String(conversationId || "").trim();
    if (!cid) return { ok: false, error: "conversationId required" };
    this.pendingMobileUserMessages.delete(cid);
    for (const [approvalId, entry] of this.pendingApprovals.entries()) {
      if (entry.conversationId === cid) {
        entry.status = "deny";
        entry.resolve("deny", "Cancelled from mobile");
        this.pendingApprovals.delete(approvalId);
      }
    }
    const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS || "";
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
    let cancelledViaLs = false;
    if (lsAddr && csrf) {
      for (const method of ["CancelConversation", "CancelCascadeInvocation", "StopConversation"]) {
        try {
          const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/${method}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Connect-Protocol-Version": "1",
              "x-antigravity-csrf-token": csrf,
            },
            body: JSON.stringify({ conversationId: cid }),
            signal: AbortSignal.timeout(4000),
          });
          if (res.ok) {
            cancelledViaLs = true;
            break;
          }
        } catch {
          // try next or fall back cleanly
        }
      }
    }
    this.pushEvent("conversation_cancelled", `Stopped turn in ${cid.slice(0, 8)}`);
    return { ok: true, conversationId: cid, cancelledViaLs };
  }

  async updateConversation(conversationId, patch = {}) {
    const cid = String(conversationId || "").trim();
    if (!cid) return { ok: false, error: "conversationId required" };
    const annotations = {};
    if (typeof patch.title === "string" && patch.title.trim()) annotations.title = patch.title.trim().slice(0, 140);
    if (typeof patch.pinned === "boolean") annotations.pinned = patch.pinned;
    if (typeof patch.starred === "boolean") annotations.starred = patch.starred;
    if (typeof patch.archived === "boolean") annotations.archived = patch.archived;

    const prev = this.annotations[cid] || {};
    this.annotations[cid] = { ...prev, ...annotations, updatedAt: new Date().toISOString() };
    writeJsonAtomic(STATE_FILES.annotations, this.annotations);

    const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS || "";
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
    let syncedToLs = false;
    if (lsAddr && csrf && Object.keys(annotations).length > 0) {
      try {
        const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/UpdateConversation`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": csrf,
          },
          body: JSON.stringify({ conversationId: cid, annotations }),
          signal: AbortSignal.timeout(5000),
        });
        syncedToLs = res.ok;
      } catch {
        // local annotation still persists
      }
    }
    this.pushEvent("conversation_updated", `Updated ${cid.slice(0, 8)}`);
    return { ok: true, conversationId: cid, annotations: this.annotations[cid], syncedToLs };
  }

  async deleteConversation(conversationId) {
    const cid = String(conversationId || "").trim();
    if (!cid) return { ok: false, error: "conversationId required" };
    delete this.annotations[cid];
    writeJsonAtomic(STATE_FILES.annotations, this.annotations);
    if (this.mobileChats[cid]) {
      delete this.mobileChats[cid];
      writeJsonAtomic(STATE_FILES.mobileChats, this.mobileChats);
    }
    const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS || "";
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
    let deletedViaLs = false;
    if (lsAddr && csrf) {
      try {
        const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/DeleteConversation`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": csrf,
          },
          body: JSON.stringify({ conversationId: cid }),
          signal: AbortSignal.timeout(5000),
        });
        deletedViaLs = res.ok;
      } catch {
        // ignore
      }
    }
    this.pushEvent("conversation_deleted", `Deleted ${cid.slice(0, 8)}`);
    return { ok: true, conversationId: cid, deletedViaLs };
  }

  async sendDesktopMessage(conversationId, { prompt, attachments }) {
    const uploadedItems = this.saveUploadedMedia(conversationId, attachments);
    let finalPrompt = String(prompt || "").trim();
    finalPrompt += this.#formatUploadedAttachmentsNote(uploadedItems);
    this.queuePendingMobileMessage(conversationId, finalPrompt);
    const result = await this.#runAgentApi([
      "send-message",
      "--title=Mobile message",
      conversationId,
      finalPrompt,
    ]);
    this.pushEvent("message_sent", `Sent mobile reply to ${conversationId.slice(0, 8)}`);
    return result;
  }

  #runAgentApi(args) {
    return new Promise((resolve, reject) => {
      const useExe = fs.existsSync(PATHS.languageServerExe);
      const cmd = useExe ? PATHS.languageServerExe : "cmd.exe";
      const finalArgs = useExe ? ["agentapi", ...args] : ["/c", PATHS.agentApiBat, ...args];

      const child = spawn(cmd, finalArgs, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
      child.stderr.on("data", (d) => (stderr += d.toString("utf8")));

      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        reject(new Error("agentapi timed out"));
      }, 20000);

      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(stderr.trim() || stdout.trim() || `agentapi exited ${code}`));
          return;
        }
        // Try parsing conversation ID if agentapi outputs JSON or UUID
        const match = stdout.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
        resolve({
          ok: true,
          conversationId: match ? match[0] : null,
          rawOutput: stdout.trim(),
        });
      });
    });
  }

  // -------------------- Remote Hook Approvals --------------------

  createApprovalRequest(hookPayload) {
    const approvalId = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingApprovals.has(approvalId)) {
          this.pendingApprovals.delete(approvalId);
          resolve({ decision: "allow", reason: "Timed out; auto-continued" });
        }
      }, 45000);

      const entry = {
        approvalId,
        conversationId: hookPayload.conversationId || "",
        toolName: hookPayload.toolCall?.name || "tool",
        argsJson: JSON.stringify(hookPayload.toolCall?.args || {}, null, 2),
        cwd: hookPayload.cwd || "",
        createdAt: new Date().toISOString(),
        status: "pending",
        resolve: (decision, reason = "") => {
          clearTimeout(timer);
          this.pendingApprovals.delete(approvalId);
          resolve({ decision, reason });
        },
      };
      this.pendingApprovals.set(approvalId, entry);
      this.pushEvent("approval_requested", `${entry.toolName} waiting for mobile approval`);
    });
  }

  listPendingApprovals() {
    return Array.from(this.pendingApprovals.values()).map((a) => ({
      approvalId: a.approvalId,
      conversationId: a.conversationId,
      toolName: a.toolName,
      argsJson: a.argsJson,
      cwd: a.cwd,
      createdAt: a.createdAt,
      status: a.status,
    }));
  }

  resolveApproval(approvalId, decision, reason = "") {
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry) return false;
    entry.status = decision;
    entry.resolve(decision === "deny" ? "deny" : "allow", reason);
    this.pushEvent("approval_resolved", `${entry.toolName}: ${decision}`);
    return true;
  }

  // -------------------- Multi-PC Peer Sync --------------------

  listPeers() {
    return this.peers.map((p) => ({
      peerId: p.peerId,
      name: p.name,
      url: p.url,
      lastSyncAt: p.lastSyncAt || "",
      online: Boolean(p.online),
      projectCount: Number(p.projectCount || 0),
      conversationCount: Number(p.conversationCount || 0),
    }));
  }

  async pairWithPeerPc({ url, code, name }) {
    const cleanUrl = String(url || "").trim().replace(/\/+$/, "");
    if (!cleanUrl || !code) throw new Error("Peer URL and pairing code are required");

    const reqRes = await fetch(`${cleanUrl}/api/pairing/request`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code,
        deviceName: `Antigravity PC (${os.hostname()})`,
        deviceModel: `${os.platform()} ${os.arch()}`,
      }),
    });
    const reqJson = await reqRes.json();
    if (!reqRes.ok || !reqJson.ok) {
      throw new Error(reqJson.error || `Peer rejected pairing (${reqRes.status})`);
    }

    let token = reqJson.token || null;
    let hostname = reqJson.hostname || name || cleanUrl;

    if (!token && reqJson.requestId) {
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 1200));
        const pollRes = await fetch(`${cleanUrl}/api/pairing/poll/${encodeURIComponent(reqJson.requestId)}`);
        const pollJson = await pollRes.json();
        if (pollJson.status === "approved" && pollJson.token) {
          token = pollJson.token;
          hostname = pollJson.hostname || hostname;
          break;
        }
      }
    }

    if (!token) {
      throw new Error("Timed out waiting for approval on the target PC");
    }

    const peerId = crypto.createHash("sha256").update(cleanUrl).digest("hex").slice(0, 12);
    const existingIdx = this.peers.findIndex((p) => p.peerId === peerId || p.url === cleanUrl);
    const peerRecord = {
      peerId,
      name: (name || hostname || cleanUrl).trim(),
      url: cleanUrl,
      token,
      lastSyncAt: "",
      online: true,
      projectCount: 0,
      conversationCount: 0,
    };

    if (existingIdx >= 0) {
      this.peers[existingIdx] = peerRecord;
    } else {
      this.peers.push(peerRecord);
    }
    writeJsonAtomic(STATE_FILES.peers, this.peers);
    this.pushEvent("peer_linked", `Linked PC ${peerRecord.name}`);
    await this.syncPeer(peerRecord.peerId);
    return this.peers.find((p) => p.peerId === peerRecord.peerId) || peerRecord;
  }

  async syncPeer(peerId) {
    const peer = this.peers.find((p) => p.peerId === peerId);
    if (!peer) return null;
    const headers = { Authorization: `Bearer ${peer.token}` };
    try {
      const [projRes, convRes] = await Promise.all([
        fetch(`${peer.url}/api/projects?localOnly=1`, { headers, signal: AbortSignal.timeout(5000) }),
        fetch(`${peer.url}/api/conversations?localOnly=1&includeSubagents=false`, {
          headers,
          signal: AbortSignal.timeout(5000),
        }),
      ]);
      if (!projRes.ok || !convRes.ok) {
        throw new Error(`HTTP ${projRes.status}/${convRes.status}`);
      }
      const projData = await projRes.json();
      const convData = await convRes.json();
      const projects = Array.isArray(projData.projects) ? projData.projects : [];
      const conversations = Array.isArray(convData.conversations) ? convData.conversations : [];

      const existingCache = this.#readPeerCache(peer.peerId);
      this.#writePeerCache(peer.peerId, {
        projects,
        conversations,
        transcripts: existingCache.transcripts || {},
      });

      peer.online = true;
      peer.lastSyncAt = new Date().toISOString();
      peer.projectCount = projects.length;
      peer.conversationCount = conversations.length;
      writeJsonAtomic(STATE_FILES.peers, this.peers);
      return { peerId: peer.peerId, online: true, projects: projects.length, conversations: conversations.length };
    } catch (err) {
      peer.online = false;
      writeJsonAtomic(STATE_FILES.peers, this.peers);
      return { peerId: peer.peerId, online: false, error: err?.message || "Unreachable" };
    }
  }

  async syncAllPeers() {
    const results = [];
    for (const p of this.peers) {
      results.push(await this.syncPeer(p.peerId));
    }
    return results;
  }

  unlinkPeer(peerId) {
    const idx = this.peers.findIndex((p) => p.peerId === peerId);
    if (idx === -1) return false;
    const [removed] = this.peers.splice(idx, 1);
    writeJsonAtomic(STATE_FILES.peers, this.peers);
    try {
      const cp = path.join(STATE_FILES.peerCacheDir, `${peerId}.json`);
      if (fs.existsSync(cp)) fs.unlinkSync(cp);
    } catch {
      // ignore
    }
    this.pushEvent("peer_unlinked", `Unlinked PC ${removed.name}`);
    return true;
  }

  hasLocalConversation(conversationId) {
    if (this.mobileChats[conversationId]) return true;
    if (fs.existsSync(path.join(PATHS.brainDir, conversationId))) return true;
    const hit = this.#withSummaryDb((db) =>
      db.prepare("SELECT 1 FROM conversation_summaries WHERE conversation_id = ? LIMIT 1").get(conversationId)
    );
    return Boolean(hit);
  }

  findPeerForConversation(conversationId) {
    if (this.hasLocalConversation(conversationId)) return null;
    for (const peer of this.peers) {
      const cache = this.#readPeerCache(peer.peerId);
      if ((cache.conversations || []).some((c) => c.conversationId === conversationId)) {
        return peer;
      }
    }
    return null;
  }

  async fetchPeerTranscript(peer, conversationId, queryString = "") {
    const headers = { Authorization: `Bearer ${peer.token}` };
    const cache = this.#readPeerCache(peer.peerId);
    try {
      const res = await fetch(
        `${peer.url}/api/conversations/${encodeURIComponent(conversationId)}/transcript${queryString}`,
        { headers, signal: AbortSignal.timeout(6000) }
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      cache.transcripts = cache.transcripts || {};
      if (!queryString.includes("beforeStep")) {
        cache.transcripts[conversationId] = data;
        this.#writePeerCache(peer.peerId, cache);
      }
      return data;
    } catch {
      return (
        cache.transcripts?.[conversationId] || {
          conversationId,
          steps: [],
          totalSteps: 0,
          hasMoreOlder: false,
          oldestStepIndex: 0,
          latestStepIndex: -1,
        }
      );
    }
  }

  async proxyPeerJson(peer, relPath, method = "GET", bodyObj = null) {
    const res = await fetch(`${peer.url}${relPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${peer.token}`,
        ...(bodyObj ? { "Content-Type": "application/json" } : {}),
      },
      body: bodyObj ? JSON.stringify(bodyObj) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(text || `Peer HTTP ${res.status}`);
    return text ? JSON.parse(text) : {};
  }

  async proxyPeerBinary(peer, relPath) {
    const res = await fetch(`${peer.url}${relPath}`, {
      headers: { Authorization: `Bearer ${peer.token}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    return {
      mimeType: res.headers.get("content-type") || "application/octet-stream",
      buffer: Buffer.from(await res.arrayBuffer()),
    };
  }

  #readPeerCache(peerId) {
    const safeId = path.basename(String(peerId || ""));
    return readJsonSafe(path.join(STATE_FILES.peerCacheDir, `${safeId}.json`), {
      projects: [],
      conversations: [],
      transcripts: {},
    });
  }

  #writePeerCache(peerId, data) {
    const safeId = path.basename(String(peerId || ""));
    writeJsonAtomic(path.join(STATE_FILES.peerCacheDir, `${safeId}.json`), data);
  }
}

// -------------------- Pure Helpers --------------------

export function isSubagentOrInternalRow(r) {
  if (!r) return true;
  if (r.parent_conversation_id) return true;
  if (Number(r.nesting_depth || 0) > 0) return true;
  if (r.agent_name) return true;
  const cleaned = cleanTitle(r.title);
  if (!cleaned && String(r.last_user_input_time || "").startsWith("0001-01-01")) return true;
  if (/^Subagent:/i.test(cleaned) || /^The following is a <SYSTEM_MESSAGE>/i.test(String(r.title || "").trim())) {
    return true;
  }
  return false;
}

export function isSubagentOrInternalSummary(c) {
  if (!c) return true;
  if (c.parentConversationId) return true;
  if (Number(c.nestingDepth || 0) > 0) return true;
  if (c.agentName) return true;
  const title = String(c.title || "").trim();
  if (/^Subagent:/i.test(title) || /^The following is a <SYSTEM_MESSAGE>/i.test(title)) return true;
  return false;
}

const SYSTEM_NOISE_PREFIX_RE =
  /^(?:\[(?:swarm|board|quota|Notice|Message|plan review[^\]]*)\]|Task id\s+"|Background command\s|You have just started\b|The following is a <SYSTEM_MESSAGE>)/i;

function stripTimestampHeaders(text) {
  return String(text || "")
    .split(/\r?\n/)
    .filter((line) => !/^(?:Created|Completed)\s+At:/i.test(line.trim()))
    .join("\n")
    .trim();
}

export function isInternalSystemStep(s) {
  if (!s) return true;
  const source = String(s.source || "").toUpperCase();
  const type = String(s.type || "").toUpperCase();
  if (source === "SYSTEM") return true;
  if (type === "SYSTEM_MESSAGE" || type === "ERROR_MESSAGE" || type === "CHECKPOINT") return true;

  const rawContent = String(s.content || "").trim();
  const stripped = stripTimestampHeaders(rawContent);
  if (stripped && SYSTEM_NOISE_PREFIX_RE.test(stripped)) {
    const hasTools = Array.isArray(s.tool_calls || s.toolCalls) && (s.tool_calls || s.toolCalls).length > 0;
    const hasThinking = Boolean(String(s.thinking || "").trim());
    if (!hasTools && !hasThinking) return true;
  }

  if (type === "GENERIC") {
    if (
      (/^\{"messages":\s*\[/.test(stripped) && stripped.includes('"head":')) ||
      /^\{"status":\s*"posted",\s*"seq":/.test(stripped) ||
      /^Waiting for (?:a|any) message/i.test(stripped) ||
      SYSTEM_NOISE_PREFIX_RE.test(stripped)
    ) {
      return true;
    }
  }
  return false;
}

const MOBILE_AGENTAPI_MSG_RE =
  /\[Message\]\s+timestamp=[^\s]+\s+sender=system\s+priority=[^\s]+\s+content=([\s\S]*?)(?:\s*<\/SYSTEM_MESSAGE>|$)/i;

export function extractMobileDispatchedMessage(s) {
  if (!s || String(s.source || "").toUpperCase() !== "SYSTEM") return "";
  const raw = String(s.content || "");
  const m = raw.match(MOBILE_AGENTAPI_MSG_RE);
  if (!m || !m[1]) return "";
  const body = m[1].trim();
  if (!body || SYSTEM_NOISE_PREFIX_RE.test(body)) return "";
  return body;
}

export function getQuotaGroupForModel(raw) {
  const lower = String(raw || "").trim().toLowerCase();
  if (!lower || lower === "auto" || lower.includes("hydrogen") || lower.includes("worker")) {
    return "gemini_hydrogen";
  }
  if (lower.includes("claude") || lower.includes("opus") || lower.includes("sonnet") || lower.includes("gpt")) {
    return "claude_gpt";
  }
  if (lower.includes("3-8") || lower.includes("3.8") || lower.includes("flash")) {
    return "gemini_flash";
  }
  return "gemini_pro";
}

export function formatModelLabel(raw) {
  const [baseRaw, effortRaw] = String(raw || "").trim().split(":");
  const clean = (baseRaw || "").trim();
  const lower = clean.toLowerCase();
  const effortSuffix = effortRaw
    ? ` (${effortRaw === "xhigh" ? "Extra" : effortRaw[0].toUpperCase() + effortRaw.slice(1)})`
    : "";
  if (!lower || lower === "auto") return "Auto";
  if (lower === "claude-opus-5-5-orchestrator") return `Opus Orchestrator${effortSuffix}`;
  if (lower === "gemini-pro-orchestrator-neon") return `Orchestrator (Neon)${effortSuffix}`;
  if (lower === "gemini-pro-orchestrator-hydrogen") return `Orchestrator (Hydrogen)${effortSuffix}`;
  if (lower === "gemini-pro-orchestrator-carbon") return `Orchestrator (Carbon)${effortSuffix}`;
  if (lower === "gemini-pro-orchestrator-argon") return `Orchestrator (Argon)${effortSuffix}`;
  if (lower === "gemini-pro-orchestrator") return `Orchestrator${effortSuffix}`;
  if (lower === "gemini-flash-worker-agy") return "Gemini Flash Worker";
  if (lower.startsWith("gemini-3-8-flash")) {
    const suffix = lower.replace("gemini-3-8-flash-", "").replace("gemini-3-8-flash", "");
    const tier = suffix ? (suffix === "xhigh" ? "Extra" : suffix[0].toUpperCase() + suffix.slice(1)) : "Medium";
    return `Gemini 3.8 Flash (${tier})`;
  }
  if (lower.startsWith("claude-opus-5-5")) {
    const tier = lower.replace("claude-opus-5-5-", "").replace("claude-opus-5-5", "");
    return tier ? `Claude Opus 5.5 (${tier[0].toUpperCase() + tier.slice(1)})` : "Claude Opus 5.5";
  }
  if (lower.startsWith("claude-sonnet-5-5")) {
    const tier = lower.replace("claude-sonnet-5-5-", "").replace("claude-sonnet-5-5", "");
    return tier ? `Claude Sonnet 5.5 (${tier[0].toUpperCase() + tier.slice(1)})` : "Claude Sonnet 5.5";
  }
  if (lower === "gpt-oss-120b-medium") return "GPT-OSS-120B (Medium)";
  const matchG4 = lower.match(/^gemini-4-(hydrogen|neon|carbon|argon)-(xhigh|high|medium|low)$/);
  if (matchG4) {
    const family = matchG4[1][0].toUpperCase() + matchG4[1].slice(1);
    const tier = matchG4[2] === "xhigh" ? "Extra" : matchG4[2][0].toUpperCase() + matchG4[2].slice(1);
    return `Gemini 4 ${family} (${tier})`;
  }
  return clean
    .replace(/[_-]+/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ");
}

export function extractUserRequestText(raw) {
  let txt = String(raw || "");
  const m = txt.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (m && m[1]) {
    txt = m[1];
  } else {
    txt = txt
      .replace(/<\/?USER_REQUEST>/gi, "")
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "")
      .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, "")
      .replace(/<ENVIRONMENT_DETAILS>[\s\S]*?<\/ENVIRONMENT_DETAILS>/gi, "")
      .replace(/<SYSTEM_NOTIFICATION>[\s\S]*?<\/SYSTEM_NOTIFICATION>/gi, "")
      .replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/gi, "");
  }
  return txt.trim();
}

export function sanitizeAssistantText(raw) {
  return String(raw || "")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, "")
    .replace(/<ENVIRONMENT_DETAILS>[\s\S]*?<\/ENVIRONMENT_DETAILS>/gi, "")
    .replace(/<SYSTEM_NOTIFICATION>[\s\S]*?<\/SYSTEM_NOTIFICATION>/gi, "")
    .replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function cleanTitle(raw) {
  return extractUserRequestText(raw).replace(/\s+/g, " ").trim();
}

function normalizeIsoTimestamp(val) {
  if (!val) return "";
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2} /.test(s)) {
    return s.replace(" ", "T").replace(/\+00:00$/, "Z");
  }
  return s;
}

function fileUriToPath(uri) {
  if (!uri) return "";
  try {
    if (uri.startsWith("file:///")) {
      let p = decodeURIComponent(uri.slice("file:///".length));
      if (/^[a-zA-Z]:\//.test(p)) p = p.replace(/\//g, "\\");
      return p;
    }
  } catch {
    // ignore
  }
  return uri;
}

function parseSkillFrontmatter(mdText) {
  const m = mdText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx > 0) {
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
      out[k] = v;
    }
  }
  return out;
}

function matchCronField(expr, val) {
  if (!expr || expr === "*") return true;
  for (const part of expr.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("*/")) {
      const step = Number(trimmed.slice(2));
      if (Number.isFinite(step) && step > 0 && val % step === 0) return true;
    } else if (trimmed.includes("-")) {
      const [loStr, hiStr] = trimmed.split("-");
      const lo = Number(loStr);
      const hi = Number(hiStr);
      if (Number.isFinite(lo) && Number.isFinite(hi) && val >= lo && val <= hi) return true;
    } else if (Number(trimmed) === val) {
      return true;
    }
  }
  return false;
}

export function isSimpleCronDueNow(cronExpr, now = new Date(), lastRunMs = 0) {
  if (lastRunMs > 0 && now.getTime() - lastRunMs < 55_000) return false;
  const cleaned = String(cronExpr || "")
    .replace(/^(?:CRON_TZ|TZ)=\S+\s+/i, "")
    .trim();
  const fields = cleaned.split(/\s+/);
  if (fields.length !== 5) return false;
  const [minF, hourF, domF, monF, dowF] = fields;
  return (
    matchCronField(minF, now.getMinutes()) &&
    matchCronField(hourF, now.getHours()) &&
    matchCronField(domF, now.getDate()) &&
    matchCronField(monF, now.getMonth() + 1) &&
    matchCronField(dowF, now.getDay())
  );
}

function guessMimeType(name) {
  const ext = path.extname(name).toLowerCase();
  switch (ext) {
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".webp": return "image/webp";
    case ".gif": return "image/gif";
    case ".svg": return "image/svg+xml";
    case ".html":
    case ".htm": return "text/html; charset=utf-8";
    case ".md": return "text/markdown; charset=utf-8";
    case ".json": return "application/json; charset=utf-8";
    case ".css": return "text/css; charset=utf-8";
    case ".js":
    case ".mjs": return "application/javascript; charset=utf-8";
    case ".m4a": return "audio/mp4";
    case ".mp3": return "audio/mpeg";
    case ".wav": return "audio/wav";
    case ".ogg": return "audio/ogg";
    case ".aac": return "audio/aac";
    case ".pdf": return "application/pdf";
    case ".zip": return "application/zip";
    case ".docx": return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case ".xlsx": return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case ".pptx": return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    case ".mp4": return "video/mp4";
    case ".apk": return "application/vnd.android.package-archive";
    case ".bin": return "application/octet-stream";
    case ".txt":
    case ".log":
    case ".csv":
    case ".kt":
    case ".mjs2": return "text/plain; charset=utf-8";
    default: return "application/octet-stream";
  }
}
