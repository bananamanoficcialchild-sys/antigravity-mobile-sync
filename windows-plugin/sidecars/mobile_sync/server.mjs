import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AntigravityStore, PATHS } from "./antigravity_store.mjs";
import { startPeerDiscovery } from "./peer_discovery.mjs";
import { createPluginUpdater } from "./plugin_updater.mjs";
import { generateQrSvg } from "./qr.mjs";
import { attachWebSocketServer } from "./ws.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(__dirname, "web");
const PLUGIN_LOGO = path.resolve(__dirname, "..", "..", "assets", "logo.png");
const BRIDGE_PORT = Number(process.env.ANTIGRAVITY_MOBILE_SYNC_PORT || process.env.PORT || 47920);
const SIDECAR_WEB_PORT = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);

const store = new AntigravityStore();
const pluginRoot = path.resolve(__dirname, "..", "..");
const pluginUpdater = createPluginUpdater({
  pluginRoot,
  onEvent: (type, msg) => store.pushEvent(type, msg),
});
pluginUpdater.startAutoUpdater();
const discovery = startPeerDiscovery({
  bridgePort: BRIDGE_PORT,
  getLanIps: () => store.getLanIpv4Addresses(),
});

function isLocalhostReq(req) {
  const remote = req.socket?.remoteAddress || "";
  return (
    remote === "127.0.0.1" ||
    remote === "::1" ||
    remote === "::ffff:127.0.0.1"
  );
}

function getBearerToken(req) {
  const auth = req.headers.authorization || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return null;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(body);
}

function sendText(res, status, text, contentType = "text/plain; charset=utf-8") {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
  });
  res.end(text);
}

async function readRawBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 25 * 1024 * 1024) throw new Error("Request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req) {
  const buf = await readRawBody(req);
  const raw = buf.toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

let wss = { clients: new Set(), broadcast() {}, closeAll() {} };

async function handleRequest(req, res, isSidecarListener = false) {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    });
    res.end();
    return;
  }

  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname;

  try {
    // ---------------- Public Health & Pairing Requests ----------------
    if (req.method === "GET" && (pathname === "/health" || pathname === "/healthz")) {
      return sendJson(res, 200, {
        ok: true,
        service: "antigravity-mobile-sync",
        version: "1.1.0",
        bridgePort: BRIDGE_PORT,
        wsClients: wss.clients.size,
      });
    }

    if (req.method === "POST" && pathname === "/api/pairing/request") {
      const body = await readJsonBody(req);
      const result = store.requestPairing(body);
      if (result.ok) {
        wss.broadcast({ type: "pairing_changed" });
      }
      return sendJson(res, result.ok ? 200 : 403, result);
    }

    if (req.method === "GET" && pathname.startsWith("/api/pairing/poll/")) {
      const requestId = decodeURIComponent(pathname.slice("/api/pairing/poll/".length));
      return sendJson(res, 200, store.pollPairingStatus(requestId));
    }

    // ---------------- Localhost-only Admin / Sidecar UI Endpoints ----------------
    const isAdminPath =
      pathname === "/" ||
      pathname === "/index.html" ||
      pathname === "/styles.css" ||
      pathname === "/app.js" ||
      pathname === "/logo.png" ||
      pathname === "/api/pairing/qr.svg" ||
      pathname === "/api/pairing/info" ||
      pathname === "/api/pairing/rotate" ||
      pathname.startsWith("/api/pairing/approve/") ||
      pathname.startsWith("/api/pairing/deny/") ||
      pathname.startsWith("/api/pairing/devices/") ||
      pathname === "/api/config/remote-url" ||
      pathname === "/api/config/settings" ||
      pathname.startsWith("/internal/");

    if (isAdminPath) {
      if (!isSidecarListener && !isLocalhostReq(req)) {
        return sendJson(res, 403, { error: "Admin & hook routes are localhost-only" });
      }

      if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        return sendText(res, 200, fs.readFileSync(path.join(WEB_DIR, "index.html"), "utf8"), "text/html; charset=utf-8");
      }
      if (req.method === "GET" && pathname === "/styles.css") {
        return sendText(res, 200, fs.readFileSync(path.join(WEB_DIR, "styles.css"), "utf8"), "text/css; charset=utf-8");
      }
      if (req.method === "GET" && pathname === "/app.js") {
        return sendText(res, 200, fs.readFileSync(path.join(WEB_DIR, "app.js"), "utf8"), "application/javascript; charset=utf-8");
      }
      if (req.method === "GET" && pathname === "/logo.png") {
        if (fs.existsSync(PLUGIN_LOGO)) {
          res.writeHead(200, { "Content-Type": "image/png" });
          return fs.createReadStream(PLUGIN_LOGO).pipe(res);
        }
        return sendJson(res, 404, { error: "Logo not found" });
      }
      if (req.method === "GET" && pathname === "/api/pairing/info") {
        await store.ensureCloudflareTunnel(BRIDGE_PORT);
        return sendJson(res, 200, store.getPairingInfo(BRIDGE_PORT));
      }
      if (req.method === "GET" && pathname === "/api/pairing/qr.svg") {
        await store.ensureCloudflareTunnel(BRIDGE_PORT);
        const info = store.getPairingInfo(BRIDGE_PORT);
        const svg = generateQrSvg(info.qrPayload);
        return sendText(res, 200, svg, "image/svg+xml; charset=utf-8");
      }
      if (req.method === "POST" && pathname === "/api/pairing/rotate") {
        const code = store.rotatePairingCode();
        return sendJson(res, 200, { ok: true, pairingCode: code });
      }
      if (req.method === "POST" && pathname.startsWith("/api/pairing/approve/")) {
        const requestId = decodeURIComponent(pathname.slice("/api/pairing/approve/".length));
        const approved = store.approvePairingRequest(requestId);
        return sendJson(res, approved ? 200 : 404, approved ? { ok: true, request: approved } : { ok: false });
      }
      if (req.method === "POST" && pathname.startsWith("/api/pairing/deny/")) {
        const requestId = decodeURIComponent(pathname.slice("/api/pairing/deny/".length));
        const ok = store.denyPairingRequest(requestId);
        return sendJson(res, ok ? 200 : 404, { ok });
      }
      if (req.method === "DELETE" && pathname.startsWith("/api/pairing/devices/")) {
        const deviceId = decodeURIComponent(pathname.slice("/api/pairing/devices/".length));
        const ok = store.revokeDevice(deviceId);
        return sendJson(res, ok ? 200 : 404, { ok });
      }
      if (req.method === "POST" && pathname === "/api/config/remote-url") {
        const body = await readJsonBody(req);
        const remoteUrl = store.setRemoteUrl(body.remoteUrl || "");
        return sendJson(res, 200, { ok: true, remoteUrl });
      }
      if (req.method === "POST" && pathname === "/api/config/settings") {
        const body = await readJsonBody(req);
        store.updateBridgeSettings(body);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === "POST" && pathname === "/internal/hook-event") {
        const payload = await readJsonBody(req);
        const evtName = payload.hookEventName || "Unknown";
        const convId = payload.conversationId || "";
        const toolName = payload.toolCall?.name || "";
        store.pushEvent(`hook_${evtName}`, `${evtName} (${convId.slice(0, 8)})`);
        wss.broadcast({
          type: "hook_event",
          hookEventName: evtName,
          conversationId: convId,
          toolName,
          timestamp: new Date().toISOString(),
        });

        if (convId) {
          if (evtName === "PreInvocation" || evtName === "SessionStart" || evtName === "PostToolUse") {
            wss.broadcast({
              type: "thinking_state",
              conversationId: convId,
              isRunning: true,
              phase: "Thinking...",
            });
          } else if (evtName === "PreToolUse") {
            wss.broadcast({
              type: "thinking_state",
              conversationId: convId,
              isRunning: true,
              phase: toolName ? `Running ${toolName.replace(/_/g, " ")}...` : "Running tool...",
            });
          } else if (evtName === "Stop") {
            wss.broadcast({
              type: "thinking_state",
              conversationId: convId,
              isRunning: false,
              phase: "",
            });
          }
        }

        if (evtName === "Stop" && convId) {
          wss.broadcast({
            type: "task_completed",
            conversationId: convId,
            title: "Antigravity finished",
            body: payload.lastUserInput || "Agent turn completed",
          });
        }

        if (
          evtName === "PreToolUse" &&
          store.state.remoteToolApprovalEnabled &&
          wss.clients.size > 0
        ) {
          const approvalPromise = store.createApprovalRequest(payload);
          wss.broadcast({
            type: "approval_requested",
            approvals: store.listPendingApprovals(),
          });
          const decision = await approvalPromise;
          return sendJson(res, 200, decision);
        }

        if (evtName === "PreInvocation" && convId) {
          const pendingTexts = store.consumePendingMobileMessages(convId);
          if (pendingTexts.length > 0) {
            return sendJson(res, 200, {
              injectSteps: pendingTexts.map((t) => ({ userMessage: t })),
            });
          }
        }

        return sendJson(res, 200, { decision: "allow" });
      }

      if (req.method === "POST" && pathname === "/internal/notify") {
        const body = await readJsonBody(req);
        wss.broadcast({
          type: "push_notification",
          title: body.title || "Antigravity",
          body: body.body || "",
          conversationId: body.conversationId || "",
          timestamp: new Date().toISOString(),
        });
        return sendJson(res, 200, { ok: true, deliveredTo: wss.clients.size });
      }
    }

    // ---------------- Multi-PC Peer Routes (Local Sidecar UI OR Bearer Auth) ----------------
    const isPeerRoute = pathname === "/api/peers" || pathname.startsWith("/api/peers/");
    const token = getBearerToken(req) || url.searchParams.get("token");
    const device = store.verifyBearerToken(token);
    const localAdminAllowed = isSidecarListener || isLocalhostReq(req);

    if (isPeerRoute) {
      if (!device && !localAdminAllowed) {
        return sendJson(res, 401, { error: "Unauthorized: valid mobile token or localhost access required" });
      }
      if (req.method === "GET" && pathname === "/api/peers") {
        return sendJson(res, 200, {
          peers: store.listPeers(),
          nearbyPeers: discovery.getNearbyPeers(),
        });
      }
      if (req.method === "POST" && pathname === "/api/peers/link") {
        const body = await readJsonBody(req);
        const peer = await store.pairWithPeerPc(body);
        wss.broadcast({ type: "conversations_invalidated" });
        return sendJson(res, 200, { ok: true, peer });
      }
      if (req.method === "POST" && pathname === "/api/peers/sync") {
        const results = await store.syncAllPeers();
        wss.broadcast({ type: "conversations_invalidated" });
        return sendJson(res, 200, { ok: true, results, peers: store.listPeers() });
      }
      if (req.method === "DELETE" && pathname.startsWith("/api/peers/")) {
        const peerId = decodeURIComponent(pathname.slice("/api/peers/".length));
        const ok = store.unlinkPeer(peerId);
        wss.broadcast({ type: "conversations_invalidated" });
        return sendJson(res, ok ? 200 : 404, { ok });
      }
    }

    // ---------------- Authenticated Mobile API ----------------
    if (!device) {
      return sendJson(res, 401, { error: "Unauthorized: valid paired mobile bearer token required" });
    }

    if (req.method === "GET" && pathname === "/api/conversations") {
      const projectId = url.searchParams.get("projectId") || "all";
      const includeSubagents = url.searchParams.get("includeSubagents") === "true";
      const includeArchived = url.searchParams.get("includeArchived") === "true";
      const localOnly = url.searchParams.get("localOnly") === "1";
      const conversations = store.listConversations({ projectId, includeSubagents, includeArchived, localOnly });
      return sendJson(res, 200, { conversations });
    }

    if (req.method === "GET" && pathname === "/api/search") {
      const q = url.searchParams.get("q") || "";
      return sendJson(res, 200, { conversations: store.searchConversations(q) });
    }

    const transcriptMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/transcript$/);
    if (req.method === "GET" && transcriptMatch) {
      const convId = decodeURIComponent(transcriptMatch[1]);
      const peer = store.findPeerForConversation(convId);
      if (peer) {
        const data = await store.fetchPeerTranscript(peer, convId, url.search);
        return sendJson(res, 200, data);
      }
      const afterStep = Number(url.searchParams.get("afterStep") ?? -1);
      const beforeStepParam = url.searchParams.get("beforeStep");
      const beforeStep = beforeStepParam !== null ? Number(beforeStepParam) : null;
      const limit = Math.min(500, Math.max(10, Number(url.searchParams.get("limit") ?? 250)));
      return sendJson(res, 200, store.getTranscript(convId, { afterStep, beforeStep, limit }));
    }

    const artifactsListMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/artifacts$/);
    if (req.method === "GET" && artifactsListMatch) {
      const convId = decodeURIComponent(artifactsListMatch[1]);
      const peer = store.findPeerForConversation(convId);
      if (peer) {
        return sendJson(res, 200, await store.proxyPeerJson(peer, pathname));
      }
      return sendJson(res, 200, { artifacts: store.listArtifacts(convId) });
    }

    const artifactGetMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/artifacts\/([^/]+)$/);
    if (req.method === "GET" && artifactGetMatch) {
      const convId = decodeURIComponent(artifactGetMatch[1]);
      const peer = store.findPeerForConversation(convId);
      if (peer) {
        const bin = await store.proxyPeerBinary(peer, pathname);
        if (!bin) return sendJson(res, 404, { error: "Artifact not found" });
        res.writeHead(200, { "Content-Type": bin.mimeType });
        return res.end(bin.buffer);
      }
      const name = decodeURIComponent(artifactGetMatch[2]);
      const art = store.readArtifact(convId, name);
      if (!art) return sendJson(res, 404, { error: "Artifact not found" });
      res.writeHead(200, { "Content-Type": art.mimeType });
      return res.end(art.buffer);
    }

    const auxMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/aux$/);
    if (req.method === "GET" && auxMatch) {
      const convId = decodeURIComponent(auxMatch[1]);
      const peer = store.findPeerForConversation(convId);
      if (peer) {
        return sendJson(res, 200, await store.proxyPeerJson(peer, pathname));
      }
      const aux = await store.getAuxData(convId, BRIDGE_PORT);
      return sendJson(res, 200, aux);
    }

    const swarmMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/swarm$/);
    if (req.method === "GET" && swarmMatch) {
      const convId = decodeURIComponent(swarmMatch[1]);
      const peer = store.findPeerForConversation(convId);
      if (peer) {
        return sendJson(res, 200, await store.proxyPeerJson(peer, pathname));
      }
      return sendJson(res, 200, { swarm: store.getSwarmOverview(convId) });
    }

    const cancelConvMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/cancel$/);
    if (req.method === "POST" && cancelConvMatch) {
      const convId = decodeURIComponent(cancelConvMatch[1]);
      const peer = store.findPeerForConversation(convId);
      if (peer) {
        const resPeer = await store.proxyPeerJson(peer, pathname, "POST", {});
        return sendJson(res, 200, resPeer);
      }
      const result = await store.cancelConversation(convId);
      wss.broadcast({
        type: "thinking_state",
        conversationId: convId,
        isRunning: false,
        phase: "",
      });
      wss.broadcast({ type: "approvals_updated", approvals: store.listPendingApprovals() });
      return sendJson(res, 200, result);
    }

    const convSingleMatch = pathname.match(/^\/api\/conversations\/([^/]+)$/);
    if (req.method === "PATCH" && convSingleMatch) {
      const convId = decodeURIComponent(convSingleMatch[1]);
      const body = await readJsonBody(req);
      const peer = store.findPeerForConversation(convId);
      if (peer) {
        const resPeer = await store.proxyPeerJson(peer, pathname, "PATCH", body);
        wss.broadcast({ type: "conversations_invalidated" });
        return sendJson(res, 200, resPeer);
      }
      const result = await store.updateConversation(convId, body);
      wss.broadcast({ type: "conversations_invalidated" });
      return sendJson(res, 200, result);
    }

    if (req.method === "DELETE" && convSingleMatch) {
      const convId = decodeURIComponent(convSingleMatch[1]);
      const peer = store.findPeerForConversation(convId);
      if (peer) {
        const resPeer = await store.proxyPeerJson(peer, pathname, "DELETE");
        wss.broadcast({ type: "conversations_invalidated" });
        return sendJson(res, 200, resPeer);
      }
      const result = await store.deleteConversation(convId);
      wss.broadcast({ type: "conversations_invalidated" });
      return sendJson(res, 200, result);
    }

    const taskLogMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/tasks\/([^/]+)$/);
    if (req.method === "GET" && taskLogMatch) {
      const convId = decodeURIComponent(taskLogMatch[1]);
      const peer = store.findPeerForConversation(convId);
      if (peer) {
        const bin = await store.proxyPeerBinary(peer, pathname);
        if (!bin) return sendJson(res, 404, { error: "Task log not found" });
        return sendText(res, 200, bin.buffer.toString("utf8"));
      }
      const logName = decodeURIComponent(taskLogMatch[2]);
      const content = store.readTaskLog(convId, logName);
      if (content === null) return sendJson(res, 404, { error: "Task log not found" });
      return sendText(res, 200, content);
    }

    if (req.method === "GET" && pathname === "/api/file") {
      const targetPath = url.searchParams.get("path") || "";
      const resolved = store.resolveAnyFile(targetPath);
      if (!resolved) return sendJson(res, 404, { error: "File not found" });
      res.writeHead(200, {
        "Content-Type": resolved.mimeType,
        "Content-Disposition": `inline; filename="${resolved.fileName.replace(/"/g, "_")}"`,
      });
      return fs.createReadStream(resolved.path).pipe(res);
    }

    const mediaMatch = pathname.match(/^\/api\/media\/([^/]+)\/([^/]+)$/);
    if (req.method === "GET" && mediaMatch) {
      const convId = decodeURIComponent(mediaMatch[1]);
      const peer = store.findPeerForConversation(convId);
      if (peer) {
        const bin = await store.proxyPeerBinary(peer, pathname);
        if (!bin) return sendJson(res, 404, { error: "Media file not found" });
        res.writeHead(200, { "Content-Type": bin.mimeType });
        return res.end(bin.buffer);
      }
      const file = decodeURIComponent(mediaMatch[2]);
      const resolved = store.resolveMediaFile(convId, file);
      if (!resolved) return sendJson(res, 404, { error: "Media file not found" });
      res.writeHead(200, { "Content-Type": resolved.mimeType });
      return fs.createReadStream(resolved.path).pipe(res);
    }

    if (req.method === "POST" && pathname === "/api/conversations") {
      const body = await readJsonBody(req);
      const created = await store.createDesktopConversation(body);
      wss.broadcast({ type: "conversations_invalidated" });
      return sendJson(res, 200, created);
    }

    const sendMsgMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/messages$/);
    if (req.method === "POST" && sendMsgMatch) {
      const convId = decodeURIComponent(sendMsgMatch[1]);
      const body = await readJsonBody(req);
      const peer = store.findPeerForConversation(convId);
      if (peer) {
        const sent = await store.proxyPeerJson(peer, pathname, "POST", body);
        wss.broadcast({ type: "conversation_updated", conversationId: convId });
        return sendJson(res, 200, sent);
      }
      const sent = await store.sendDesktopMessage(convId, body);
      wss.broadcast({ type: "conversation_updated", conversationId: convId });
      return sendJson(res, 200, sent);
    }

    if (req.method === "POST" && pathname === "/api/sync/mobile-chats") {
      const body = await readJsonBody(req);
      const resSync = store.syncMobileChats(body.chats || []);
      wss.broadcast({ type: "conversations_invalidated" });
      return sendJson(res, 200, resSync);
    }

    if (req.method === "GET" && pathname === "/api/projects") {
      const localOnly = url.searchParams.get("localOnly") === "1";
      return sendJson(res, 200, { projects: store.listProjects({ localOnly }) });
    }

    if (req.method === "GET" && pathname === "/api/customizations") {
      return sendJson(res, 200, store.listCustomizations());
    }

    if (req.method === "GET" && pathname === "/api/settings") {
      return sendJson(res, 200, store.getGlobalSettings());
    }

    if (req.method === "GET" && pathname === "/api/settings/bridge") {
      const info = store.getPairingInfo(BRIDGE_PORT);
      return sendJson(res, 200, {
        remoteToolApprovalEnabled: info.remoteToolApprovalEnabled,
        autoApproveRemainingSec: info.autoApproveRemainingSec,
        pairedDevicesCount: info.pairedDevices.length,
        bridgePort: BRIDGE_PORT,
      });
    }

    if (req.method === "POST" && pathname === "/api/settings/bridge") {
      const body = await readJsonBody(req);
      store.updateBridgeSettings(body || {});
      const info = store.getPairingInfo(BRIDGE_PORT);
      return sendJson(res, 200, {
        ok: true,
        remoteToolApprovalEnabled: info.remoteToolApprovalEnabled,
        autoApproveRemainingSec: info.autoApproveRemainingSec,
      });
    }

    if (req.method === "GET" && pathname === "/api/usage") {
      return sendJson(res, 200, store.getUsageSummary());
    }

    if (req.method === "GET" && pathname === "/api/plugin/update-status") {
      return sendJson(res, 200, await pluginUpdater.checkLatest());
    }

    if (req.method === "POST" && pathname === "/api/plugin/update") {
      return sendJson(res, 200, await pluginUpdater.applyUpdate({ autoRestart: true }));
    }

    if (req.method === "POST" && pathname === "/api/system/power") {
      const body = await readJsonBody(req);
      const action = String(body?.action || "").trim().toLowerCase();
      if (!["shutdown", "stop_antigravity", "stop_tunnel"].includes(action)) {
        return sendJson(res, 400, { ok: false, error: "Invalid power action" });
      }
      store.pushEvent("power_action", `Remote power action requested: ${action}`);
      sendJson(res, 200, { ok: true, action });
      setTimeout(() => {
        try {
          if (action === "stop_tunnel" || action === "stop_antigravity" || action === "shutdown") {
            spawn("taskkill", ["/IM", "cloudflared.exe", "/F"], { windowsHide: true, detached: true, stdio: "ignore" }).unref();
            store.setRemoteUrl("");
          }
          if (action === "stop_antigravity") {
            spawn("taskkill", ["/IM", "Antigravity.exe", "/F"], { windowsHide: true, detached: true, stdio: "ignore" }).unref();
          }
          if (action === "shutdown") {
            spawn("shutdown", ["/s", "/t", "5"], { windowsHide: true, detached: true, stdio: "ignore" }).unref();
          }
        } catch {
          // ignore
        }
      }, 400);
      return;
    }

    if (req.method === "GET" && pathname === "/api/mentions") {
      const wsPath = url.searchParams.get("workspace") || "";
      const q = url.searchParams.get("q") || "";
      return sendJson(res, 200, { items: store.getMentions(wsPath, q) });
    }

    if (req.method === "GET" && pathname === "/api/schedules") {
      return sendJson(res, 200, { schedules: store.listSchedules() });
    }

    if (req.method === "POST" && pathname === "/api/schedules") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, { schedule: store.createSchedule(body) });
    }

    const schedPatchMatch = pathname.match(/^\/api\/schedules\/([^/]+)$/);
    if (req.method === "PATCH" && schedPatchMatch) {
      const id = decodeURIComponent(schedPatchMatch[1]);
      const body = await readJsonBody(req);
      const updated = store.updateSchedule(id, body);
      return sendJson(res, updated ? 200 : 404, updated ? { schedule: updated } : { error: "Not found" });
    }

    if (req.method === "DELETE" && schedPatchMatch) {
      const id = decodeURIComponent(schedPatchMatch[1]);
      const ok = store.deleteSchedule(id);
      return sendJson(res, ok ? 200 : 404, { ok });
    }

    const schedRunMatch = pathname.match(/^\/api\/schedules\/([^/]+)\/run$/);
    if (req.method === "POST" && schedRunMatch) {
      const id = decodeURIComponent(schedRunMatch[1]);
      const out = await store.runScheduleNow(id);
      if (!out) return sendJson(res, 404, { error: "Schedule not found" });
      wss.broadcast({ type: "conversations_invalidated" });
      return sendJson(res, 200, out);
    }

    if (req.method === "GET" && pathname === "/api/sidecars") {
      return sendJson(res, 200, { sidecars: await store.listSidecars(BRIDGE_PORT) });
    }

    const sidecarProxyMatch = pathname.match(/^\/api\/sidecars\/([^/]+)\/([^/]+)(\/.*)?$/);
    if (sidecarProxyMatch) {
      const pluginName = decodeURIComponent(sidecarProxyMatch[1]);
      const sidecarName = decodeURIComponent(sidecarProxyMatch[2]);
      const subPath = sidecarProxyMatch[3] || "/";
      const targetBase = store.resolveSidecarTarget(pluginName, sidecarName, BRIDGE_PORT);
      if (!targetBase) {
        return sendJson(res, 404, { error: `Sidecar ${pluginName}/${sidecarName} is not currently running` });
      }
      const fwdParams = new URLSearchParams(url.searchParams);
      fwdParams.delete("token");
      const qs = fwdParams.toString();
      const targetUrl = `${targetBase}${subPath}${qs ? `?${qs}` : ""}`;
      const hasBody = !["GET", "HEAD", "OPTIONS"].includes(req.method || "GET");
      const rawBody = hasBody ? await readRawBody(req) : undefined;
      const fwdHeaders = {};
      if (req.headers["content-type"]) fwdHeaders["Content-Type"] = req.headers["content-type"];
      if (req.headers["accept"]) fwdHeaders["Accept"] = req.headers["accept"];
      try {
        const upRes = await fetch(targetUrl, {
          method: req.method,
          headers: fwdHeaders,
          body: rawBody,
          signal: AbortSignal.timeout(15000),
        });
        if (subPath === "/preload.js" && upRes.status === 404) {
          return sendText(res, 200, "window.__ANTIGRAVITY_MOBILE_PROXY__ = true;", "application/javascript; charset=utf-8");
        }
        const buf = Buffer.from(await upRes.arrayBuffer());
        const outHeaders = {
          "Content-Type": upRes.headers.get("content-type") || "application/octet-stream",
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
        };
        res.writeHead(upRes.status, outHeaders);
        return res.end(buf);
      } catch (proxyErr) {
        return sendJson(res, 502, { error: `Sidecar unreachable: ${proxyErr?.message || "timeout"}` });
      }
    }

    if (req.method === "GET" && pathname === "/api/approvals") {
      return sendJson(res, 200, { approvals: store.listPendingApprovals() });
    }

    const approvalDecisionMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/decision$/);
    if (req.method === "POST" && approvalDecisionMatch) {
      const id = decodeURIComponent(approvalDecisionMatch[1]);
      const body = await readJsonBody(req);
      const ok = store.resolveApproval(id, body.decision || "allow", body.reason || "");
      wss.broadcast({ type: "approvals_updated", approvals: store.listPendingApprovals() });
      return sendJson(res, ok ? 200 : 404, { ok });
    }

    return sendJson(res, 404, { error: "Route not found" });
  } catch (err) {
    return sendJson(res, 500, { error: err?.message || "Internal server error" });
  }
}

const bridgeServer = http.createServer((req, res) => handleRequest(req, res, false));

wss = attachWebSocketServer(bridgeServer, {
  onConnect(client, _req, url) {
    const token = url.searchParams.get("token");
    const device = store.verifyBearerToken(token);
    if (!device) return false;
    client.meta = {
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      subscribedConvId: url.searchParams.get("conversationId") || "",
      lastSentStep: -1,
    };
    setImmediate(() => {
      client.sendJson({
        type: "connected",
        deviceId: device.deviceId,
        hostname: store.getPairingInfo(BRIDGE_PORT).hostname,
        approvals: store.listPendingApprovals(),
      });
    });
    return true;
  },
  onMessage(client, text) {
    try {
      const msg = JSON.parse(text);
      if (msg.type === "subscribe") {
        client.meta.subscribedConvId = msg.conversationId || "";
        client.meta.lastSentStep = typeof msg.lastStepIndex === "number" ? msg.lastStepIndex : -1;
      } else if (msg.type === "ping") {
        client.sendJson({ type: "pong" });
      }
    } catch {
      // ignore malformed message
    }
  },
});

const convMtimes = new Map();
const convRunningState = new Map();
const pollWatcher = setInterval(() => {
  if (wss.clients.size === 0) return;
  try {
    const subIds = new Set();
    for (const c of wss.clients) {
      if (c.meta.subscribedConvId) subIds.add(c.meta.subscribedConvId);
    }

    for (const convId of subIds) {
      const runningInfo = store.getConversationRunningState(convId);
      const prevRunning = convRunningState.get(convId);
      if (prevRunning !== runningInfo.isRunning) {
        convRunningState.set(convId, runningInfo.isRunning);
        wss.broadcast(
          {
            type: "thinking_state",
            conversationId: convId,
            isRunning: runningInfo.isRunning,
            phase: runningInfo.isRunning ? "Thinking..." : "",
          },
          (c) => c.meta.subscribedConvId === convId
        );
      }

      const tPath = path.join(PATHS.brainDir, convId, ".system_generated", "logs", "transcript.jsonl");
      if (!fs.existsSync(tPath)) continue;
      const st = fs.statSync(tPath);
      const prevMtime = convMtimes.get(convId) || 0;
      if (st.mtimeMs !== prevMtime) {
        convMtimes.set(convId, st.mtimeMs);
        for (const c of wss.clients) {
          if (c.meta.subscribedConvId !== convId) continue;
          const delta = store.getTranscript(convId, { afterStep: c.meta.lastSentStep, limit: 100 });
          if (typeof delta.latestStepIndex === "number" && delta.latestStepIndex > c.meta.lastSentStep) {
            c.meta.lastSentStep = delta.latestStepIndex;
          }
          if (delta.steps.length > 0) {
            c.sendJson({
              type: "transcript_delta",
              conversationId: convId,
              isRunning: delta.isRunning || runningInfo.isRunning,
              steps: delta.steps,
            });
          }
        }
        wss.broadcast({ type: "conversation_updated", conversationId: convId });
      }
    }
  } catch {
    // ignore transient FS reads
  }
}, 500);
pollWatcher.unref();

const peerSyncInterval = setInterval(async () => {
  if (store.peers.length === 0) return;
  try {
    await store.syncAllPeers();
    wss.broadcast({ type: "conversations_invalidated" });
  } catch {
    // ignore transient peer sync error
  }
}, 30000);
peerSyncInterval.unref();

const scheduleTickInterval = setInterval(async () => {
  try {
    await store.tickDueSchedules();
  } catch {
    // ignore transient schedule tick error
  }
}, 30000);
scheduleTickInterval.unref();

bridgeServer.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.warn(`LAN bridge port ${BRIDGE_PORT} already in use; sidecar UI remains active.`);
  } else {
    console.error("Bridge server error:", err);
  }
});

bridgeServer.listen(BRIDGE_PORT, "0.0.0.0", () => {
  const info = store.getPairingInfo(BRIDGE_PORT);
  store.saveRuntimeInfo(BRIDGE_PORT, info.lanUrls);
  console.log(`Antigravity Mobile Sync Bridge listening on port ${BRIDGE_PORT}`);
  console.log(`Pairing Code: ${info.pairingCode}`);
  console.log(`Sidecar Web UI: http://127.0.0.1:${BRIDGE_PORT}/`);
});

let sidecarWebServer = null;
if (SIDECAR_WEB_PORT > 0 && SIDECAR_WEB_PORT !== BRIDGE_PORT) {
  sidecarWebServer = http.createServer((req, res) => handleRequest(req, res, true));
  sidecarWebServer.on("error", (err) => {
    console.error(`Sidecar web server error on port ${SIDECAR_WEB_PORT}:`, err);
  });
  sidecarWebServer.listen(SIDECAR_WEB_PORT, "127.0.0.1", () => {
    console.log(`Antigravity Sidecar Web UI listening on http://127.0.0.1:${SIDECAR_WEB_PORT}/`);
  });
}

function shutdown() {
  discovery.stop();
  wss.closeAll();
  if (sidecarWebServer) sidecarWebServer.close();
  bridgeServer.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
