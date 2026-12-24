import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const RUNTIME_PATH = path.join(
  os.homedir(),
  ".gemini",
  "antigravity",
  "plugin_data",
  "antigravity-mobile-sync",
  "bridge-runtime.json"
);

function getBridgeBaseUrl() {
  let port = Number(process.env.ANTIGRAVITY_MOBILE_SYNC_PORT || 47920);
  try {
    if (fs.existsSync(RUNTIME_PATH)) {
      const rt = JSON.parse(fs.readFileSync(RUNTIME_PATH, "utf8"));
      if (rt?.port) port = rt.port;
    }
  } catch {
    // ignore
  }
  return `http://127.0.0.1:${port}`;
}

async function callBridge(pathname, method = "GET", body = null) {
  const url = `${getBridgeBaseUrl()}${pathname}`;
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  try {
    return { ok: res.ok, status: res.status, data: JSON.parse(text) };
  } catch {
    return { ok: res.ok, status: res.status, data: text };
  }
}

const TOOLS = [
  {
    name: "mobile_sync_status",
    description: "Check whether the Antigravity Mobile Sync WebSocket/HTTP bridge is running, connected client count, and sync health.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "mobile_sync_get_pairing_info",
    description: "Get the current pairing code, LAN IP URLs, optional remote tunnel URL, and QR payload string for connecting the Antigravity Android app.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "mobile_sync_list_devices",
    description: "List all pending pairing requests and approved Android mobile devices.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "mobile_sync_approve_device",
    description: "Approve a pending Android mobile pairing request by requestId.",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string", description: "Pending pairing request ID to approve" },
      },
      required: ["requestId"],
      additionalProperties: false,
    },
  },
  {
    name: "mobile_sync_revoke_device",
    description: "Revoke access for a paired Android device by deviceId.",
    inputSchema: {
      type: "object",
      properties: {
        deviceId: { type: "string", description: "Paired device ID to revoke" },
      },
      required: ["deviceId"],
      additionalProperties: false,
    },
  },
  {
    name: "mobile_sync_push_notification",
    description: "Broadcast a rich push notification event to all connected Antigravity Android devices.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Notification title" },
        body: { type: "string", description: "Notification message body" },
        conversationId: { type: "string", description: "Optional conversation ID to open on tap" },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "mobile_sync_list_peers",
    description: "List linked remote Antigravity PCs and nearby LAN Antigravity instances discovered for multi-PC project and chat sync.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "mobile_sync_link_peer",
    description: "Link another Windows/desktop Antigravity PC by URL and pairing code to sync its projects and chats.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Base HTTP/HTTPS URL of the other PC's Mobile Sync bridge" },
        code: { type: "string", description: "Pairing code displayed on the other PC" },
        name: { type: "string", description: "Optional display label for the other PC" },
      },
      required: ["url", "code"],
      additionalProperties: false,
    },
  },
  {
    name: "mobile_sync_sync_peers",
    description: "Trigger an immediate multi-PC sync of projects and chats from all linked Antigravity PCs.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "mobile_sync_status": {
      const res = await callBridge("/health");
      return textResult(JSON.stringify(res.data, null, 2));
    }
    case "mobile_sync_get_pairing_info": {
      const res = await callBridge("/api/pairing/info");
      return textResult(JSON.stringify(res.data, null, 2));
    }
    case "mobile_sync_list_devices": {
      const res = await callBridge("/api/pairing/info");
      const out = {
        pendingRequests: res.data?.pendingRequests || [],
        pairedDevices: res.data?.pairedDevices || [],
      };
      return textResult(JSON.stringify(out, null, 2));
    }
    case "mobile_sync_approve_device": {
      const res = await callBridge(`/api/pairing/approve/${encodeURIComponent(args.requestId)}`, "POST");
      return textResult(JSON.stringify(res.data, null, 2));
    }
    case "mobile_sync_revoke_device": {
      const res = await callBridge(`/api/pairing/devices/${encodeURIComponent(args.deviceId)}`, "DELETE");
      return textResult(JSON.stringify(res.data, null, 2));
    }
    case "mobile_sync_push_notification": {
      const res = await callBridge("/internal/notify", "POST", {
        title: args.title,
        body: args.body,
        conversationId: args.conversationId || "",
      });
      return textResult(JSON.stringify(res.data, null, 2));
    }
    case "mobile_sync_list_peers": {
      const res = await callBridge("/api/peers");
      return textResult(JSON.stringify(res.data, null, 2));
    }
    case "mobile_sync_link_peer": {
      const res = await callBridge("/api/peers/link", "POST", {
        url: args.url,
        code: args.code,
        name: args.name || "",
      });
      return textResult(JSON.stringify(res.data, null, 2));
    }
    case "mobile_sync_sync_peers": {
      const res = await callBridge("/api/peers/sync", "POST", {});
      return textResult(JSON.stringify(res.data, null, 2));
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function textResult(text) {
  return { content: [{ type: "text", text }] };
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = req;
  try {
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "antigravity-mobile-sync", version: "1.0.0" },
        },
      });
    } else if (method === "notifications/initialized") {
      // no-op notification
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      const result = await handleToolCall(params?.name, params?.arguments);
      send({ jsonrpc: "2.0", id, result });
    } else if (id !== undefined) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (err) {
    if (id !== undefined) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: err?.message || String(err) },
      });
    }
  }
});
