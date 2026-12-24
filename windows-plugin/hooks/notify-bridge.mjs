import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const RUNTIME_PATH = path.join(
  os.homedir(),
  ".gemini",
  "antigravity",
  "plugin_data",
  "antigravity-mobile-sync",
  "bridge-runtime.json"
);

const isPreToolFlag = process.argv.includes("--pre-tool");

function writeOutput(isPreTool, obj) {
  if (isPreTool) {
    process.stdout.write(JSON.stringify(obj || { decision: "allow" }));
  } else {
    process.stdout.write("{}");
  }
}

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    writeOutput(isPreToolFlag, { decision: "allow" });
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    writeOutput(isPreToolFlag, { decision: "allow" });
    return;
  }

  const isPreTool = isPreToolFlag || payload?.hookEventName === "PreToolUse";
  const hookEventName = String(payload?.hookEventName || "");

  let port = Number(process.env.ANTIGRAVITY_MOBILE_SYNC_PORT || 47920);
  try {
    if (fs.existsSync(RUNTIME_PATH)) {
      const rt = JSON.parse(fs.readFileSync(RUNTIME_PATH, "utf8"));
      if (rt?.port) port = rt.port;
    }
  } catch {
    // ignore
  }

  const controller = new AbortController();
  const timeoutMs = isPreTool ? 46000 : 1200;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`http://127.0.0.1:${port}/internal/hook-event`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      writeOutput(isPreTool, { decision: "allow" });
      return;
    }
    const result = await res.json();
    if (!isPreTool && (hookEventName === "PreInvocation" || hookEventName === "SessionStart")) {
      if (Array.isArray(result?.injectSteps) && result.injectSteps.length > 0) {
        process.stdout.write(JSON.stringify({ injectSteps: result.injectSteps }));
        return;
      }
    }
    if (isPreTool && result?.decision === "deny") {
      writeOutput(true, {
        decision: "deny",
        reason: result.reason || "Denied remotely from Antigravity Android app",
      });
      return;
    }
    writeOutput(isPreTool, { decision: "allow" });
  } catch {
    clearTimeout(timer);
    // Fail open cleanly so Windows Antigravity never blocks when bridge isn't running
    writeOutput(isPreTool, { decision: "allow" });
  }
}

main().catch(() => writeOutput(isPreToolFlag, { decision: "allow" }));
