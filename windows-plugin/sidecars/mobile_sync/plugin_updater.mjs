import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_REPO = "bananamanoficcialchild-sys/antigravity-mobile-sync";
const CHECK_INTERVAL_MS = 30 * 60 * 1000;

function normalizeVersion(raw) {
  return String(raw || "").trim().replace(/^v/i, "");
}

function semverScore(raw) {
  const parts = normalizeVersion(raw)
    .split(".")
    .map((p) => parseInt(p.replace(/[^0-9]/g, ""), 10) || 0);
  return (parts[0] || 0) * 10000 + (parts[1] || 0) * 100 + (parts[2] || 0);
}

export function isNewerVersion(installed, remote) {
  const iNorm = normalizeVersion(installed);
  const rNorm = normalizeVersion(remote);
  if (!rNorm || (iNorm && iNorm.toLowerCase() === rNorm.toLowerCase())) return false;
  return semverScore(rNorm) > semverScore(iNorm);
}

export function createPluginUpdater({ pluginRoot, onEvent }) {
  const pluginJsonPath = path.join(pluginRoot, "plugin.json");
  let status = {
    currentVersion: readCurrentVersion(),
    latestVersion: "",
    updateAvailable: false,
    lastCheckedAt: "",
    updating: false,
    error: "",
  };

  function readCurrentVersion() {
    try {
      const raw = fs.readFileSync(pluginJsonPath, "utf8").replace(/^\uFEFF/, "");
      const obj = JSON.parse(raw);
      return normalizeVersion(obj.version || "1.0.0");
    } catch {
      return "1.0.0";
    }
  }

  async function checkLatest() {
    try {
      const currentVersion = readCurrentVersion();
      const res = await fetch(`https://api.github.com/repos/${DEFAULT_REPO}/releases/latest`, {
        headers: {
          "User-Agent": `AntigravityMobileSyncPlugin/${currentVersion}`,
          Accept: "application/vnd.github+json",
        },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} checking GitHub releases`);
      }
      const data = await res.json();
      const latestVersion = normalizeVersion(data.tag_name || "");
      const zipAsset = Array.isArray(data.assets)
        ? data.assets.find((a) => String(a.name || "").endsWith(".zip"))
        : null;
      const updateAvailable = Boolean(zipAsset && isNewerVersion(currentVersion, latestVersion));
      status = {
        ...status,
        currentVersion,
        latestVersion,
        updateAvailable,
        zipUrl: zipAsset?.browser_download_url || "",
        lastCheckedAt: new Date().toISOString(),
        error: "",
      };
      return status;
    } catch (err) {
      status = {
        ...status,
        lastCheckedAt: new Date().toISOString(),
        error: err?.message || String(err),
      };
      return status;
    }
  }

  async function applyUpdate({ autoRestart = true } = {}) {
    if (status.updating) return { ok: false, error: "Update already in progress" };
    const latest = await checkLatest();
    if (!latest.updateAvailable || !latest.zipUrl) {
      return { ok: true, updated: false, status: latest };
    }

    status = { ...status, updating: true, error: "" };
    const tmpZip = path.join(os.tmpdir(), "antigravity-mobile-sync-update.zip");
    try {
      const res = await fetch(latest.zipUrl, {
        headers: { "User-Agent": `AntigravityMobileSyncPlugin/${latest.currentVersion}` },
        signal: AbortSignal.timeout(60000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} downloading plugin zip`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) throw new Error("Downloaded plugin zip is empty");
      fs.writeFileSync(tmpZip, buf);

      await new Promise((resolve, reject) => {
        const ps = spawn(
          "powershell",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `Expand-Archive -Path '${tmpZip.replace(/'/g, "''")}' -DestinationPath '${pluginRoot.replace(/'/g, "''")}' -Force`,
          ],
          { windowsHide: true, stdio: "ignore" }
        );
        ps.on("error", reject);
        ps.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`Expand-Archive exited ${code}`))));
      });

      try { fs.unlinkSync(tmpZip); } catch { /* ignore */ }
      status = {
        ...status,
        currentVersion: latest.latestVersion,
        updateAvailable: false,
        updating: false,
        error: "",
      };
      onEvent?.("plugin_updated", `Plugin updated to v${latest.latestVersion}`);

      if (autoRestart) {
        setTimeout(() => process.exit(0), 600);
      }
      return { ok: true, updated: true, version: latest.latestVersion };
    } catch (err) {
      try { fs.unlinkSync(tmpZip); } catch { /* ignore */ }
      status = { ...status, updating: false, error: err?.message || String(err) };
      return { ok: false, error: status.error };
    }
  }

  function startAutoUpdater() {
    const initial = setTimeout(() => {
      applyUpdate({ autoRestart: true }).catch(() => {});
    }, 10000);
    initial.unref?.();

    const timer = setInterval(() => {
      applyUpdate({ autoRestart: true }).catch(() => {});
    }, CHECK_INTERVAL_MS);
    timer.unref?.();
  }

  return {
    getStatus: () => status,
    checkLatest,
    applyUpdate,
    startAutoUpdater,
  };
}
