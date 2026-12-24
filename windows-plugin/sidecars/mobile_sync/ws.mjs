import crypto from "node:crypto";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/**
 * Minimal pure-Node RFC 6455 WebSocket server attached to an existing http.Server.
 */
export function attachWebSocketServer(httpServer, options = {}) {
  const clients = new Set();
  const { onConnect, onMessage, onClose } = options;

  httpServer.on("upgrade", (req, socket, head) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const wsKey = req.headers["sec-websocket-key"];
      const upgradeHeader = (req.headers.upgrade || "").toLowerCase();
      if (!wsKey || upgradeHeader !== "websocket") {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
        return;
      }

      const accept = crypto
        .createHash("sha1")
        .update(wsKey + WS_GUID)
        .digest("base64");

      const client = createClient(socket, req, url);
      if (onConnect) {
        const allowed = onConnect(client, req, url);
        if (allowed === false) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }
      }

      const headers = [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n");

      socket.write(headers);
      try {
        socket.setKeepAlive(true, 30_000);
        socket.setNoDelay(true);
      } catch {
        // ignore socket option failures on virtual sockets
      }
      clients.add(client);

      if (head && head.length > 0) {
        client._feed(head);
      }
    } catch {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
  });

  function createClient(socket, req, url) {
    let buffer = Buffer.alloc(0);
    let closed = false;
    let fragOpcode = null;
    let fragChunks = [];

    const client = {
      id: crypto.randomUUID(),
      socket,
      req,
      url,
      meta: {},
      missedPings: 0,
      sendJson(obj) {
        client.sendText(JSON.stringify(obj));
      },
      sendText(text) {
        if (closed || socket.destroyed) return;
        const payload = Buffer.from(text, "utf8");
        socket.write(encodeFrame(0x1, payload));
      },
      ping() {
        if (closed || socket.destroyed) return;
        socket.write(encodeFrame(0x9, Buffer.alloc(0)));
      },
      close(code = 1000, reason = "") {
        if (closed || socket.destroyed) return;
        closed = true;
        const reasonBuf = Buffer.from(reason, "utf8");
        const payload = Buffer.alloc(2 + reasonBuf.length);
        payload.writeUInt16BE(code, 0);
        reasonBuf.copy(payload, 2);
        try {
          socket.end(encodeFrame(0x8, payload));
        } catch {
          socket.destroy();
        }
        clients.delete(client);
      },
      _feed(chunk) {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 2) {
          const b0 = buffer[0];
          const b1 = buffer[1];
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let payloadLen = b1 & 0x7f;
          let offset = 2;

          if (payloadLen === 126) {
            if (buffer.length < 4) return;
            payloadLen = buffer.readUInt16BE(2);
            offset = 4;
          } else if (payloadLen === 127) {
            if (buffer.length < 10) return;
            const hi = buffer.readUInt32BE(2);
            const lo = buffer.readUInt32BE(6);
            payloadLen = hi * 0x100000000 + lo;
            offset = 10;
          }

          if (payloadLen > 16 * 1024 * 1024) {
            client.close(1009, "Message too large");
            return;
          }

          const maskLen = masked ? 4 : 0;
          if (buffer.length < offset + maskLen + payloadLen) return;

          const maskKey = masked ? buffer.subarray(offset, offset + 4) : null;
          offset += maskLen;
          const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
          buffer = buffer.subarray(offset + payloadLen);

          if (masked && maskKey) {
            for (let i = 0; i < payload.length; i++) {
              payload[i] ^= maskKey[i & 3];
            }
          }

          if (opcode === 0x8) {
            client.close(1000);
            return;
          } else if (opcode === 0x9) {
            client.missedPings = 0;
            if (!closed && !socket.destroyed) {
              socket.write(encodeFrame(0xA, payload));
            }
            continue;
          } else if (opcode === 0xA) {
            client.missedPings = 0;
            continue;
          }

          client.missedPings = 0;

          if (opcode === 0x0) {
            fragChunks.push(payload);
            if (fin && fragOpcode !== null) {
              const full = Buffer.concat(fragChunks);
              const op = fragOpcode;
              fragOpcode = null;
              fragChunks = [];
              if (op === 0x1 && onMessage) onMessage(client, full.toString("utf8"));
            }
          } else if (!fin) {
            fragOpcode = opcode;
            fragChunks = [payload];
          } else {
            if (opcode === 0x1 && onMessage) {
              onMessage(client, payload.toString("utf8"));
            }
          }
        }
      },
    };

    socket.on("data", (chunk) => client._feed(chunk));
    socket.on("close", () => {
      if (!closed) closed = true;
      clients.delete(client);
      if (onClose) onClose(client);
    });
    socket.on("error", () => {
      closed = true;
      clients.delete(client);
    });

    return client;
  }

  const keepalive = setInterval(() => {
    for (const c of clients) {
      c.missedPings += 1;
      if (c.missedPings >= 3) {
        c.close(1001, "Timeout");
        continue;
      }
      c.ping();
    }
  }, 45000);
  keepalive.unref();

  return {
    clients,
    broadcast(obj, predicate) {
      const txt = JSON.stringify(obj);
      for (const c of clients) {
        if (!predicate || predicate(c)) {
          c.sendText(txt);
        }
      }
    },
    closeAll() {
      clearInterval(keepalive);
      for (const c of [...clients]) c.close(1001, "Server shutting down");
    },
  };
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    header.writeUInt32BE(len >>> 0, 6);
  }
  return Buffer.concat([header, payload]);
}
