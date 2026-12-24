import crypto from "node:crypto";
import dgram from "node:dgram";
import os from "node:os";

const DISCOVERY_PORT = Number(process.env.ANTIGRAVITY_PEER_DISCOVERY_PORT || 47921);

/**
 * Pure-Node UDP LAN discovery beacon so nearby Windows Antigravity instances
 * find each other automatically for multi-PC project & chat sync.
 */
export function startPeerDiscovery({ bridgePort, getLanIps }) {
  if (process.env.ANTIGRAVITY_DISABLE_UDP === "1") {
    return {
      instanceId: "disabled",
      getNearbyPeers: () => [],
      stop: () => {},
    };
  }

  const instanceId = crypto.randomUUID();
  const discovered = new Map();
  let socket = null;
  let timer = null;

  try {
    socket = dgram.createSocket({ type: "udp4", reuseAddr: true });

    socket.on("message", (msg, rinfo) => {
      try {
        const data = JSON.parse(msg.toString("utf8"));
        if (data?.type !== "antigravity_peer_beacon") return;
        if (!data.instanceId || data.instanceId === instanceId) return;
        const port = Number(data.port || 47920);
        const hostIp = rinfo.address;
        discovered.set(data.instanceId, {
          instanceId: data.instanceId,
          hostname: data.hostname || hostIp,
          url: `http://${hostIp}:${port}`,
          port,
          lastSeenAt: Date.now(),
        });
      } catch {
        // ignore malformed packets
      }
    });

    socket.on("error", () => {
      // non-fatal on restricted networks
    });

    socket.bind(DISCOVERY_PORT, () => {
      try {
        socket.setBroadcast(true);
      } catch {
        // ignore
      }
      broadcastBeacon();
    });

    const broadcastBeacon = () => {
      if (!socket) return;
      const payload = Buffer.from(
        JSON.stringify({
          type: "antigravity_peer_beacon",
          instanceId,
          hostname: os.hostname(),
          port: bridgePort,
        }),
        "utf8"
      );
      const targets = new Set(["255.255.255.255"]);
      for (const ipObj of getLanIps()) {
        const parts = ipObj.address.split(".");
        if (parts.length === 4) {
          targets.add(`${parts[0]}.${parts[1]}.${parts[2]}.255`);
        }
      }
      for (const dest of targets) {
        try {
          socket.send(payload, 0, payload.length, DISCOVERY_PORT, dest);
        } catch {
          // ignore per-interface send errors
        }
      }
    };

    timer = setInterval(broadcastBeacon, 15000);
    timer.unref();
  } catch {
    // UDP blocked or unavailable; manual URL linking still works seamlessly
  }

  return {
    instanceId,
    getNearbyPeers() {
      const now = Date.now();
      const out = [];
      for (const [id, peer] of discovered.entries()) {
        if (now - peer.lastSeenAt > 45000) {
          discovered.delete(id);
        } else {
          out.push({
            instanceId: peer.instanceId,
            hostname: peer.hostname,
            url: peer.url,
            port: peer.port,
            lastSeenAt: new Date(peer.lastSeenAt).toISOString(),
          });
        }
      }
      return out;
    },
    stop() {
      if (timer) clearInterval(timer);
      try {
        socket?.close();
      } catch {
        // ignore
      }
    },
  };
}
