# Antigravity Mobile

Android app + Windows plugin that syncs Google Antigravity chats, models, swarm boards, sidecars, and files to your phone.

## Features
- **Live Chat, Swarm & Sidecar Windows**: Real-time WebSocket sync, full-screen drawer, `sidecar://` reverse proxy, and inter-agent noise filtering.
- **Cloudflare-First QR Pairing**: Pairs directly through your active Cloudflare tunnel so it works from anywhere on mobile data.
- **NewTube-Style GitHub Auto-Updater**: Checks `releases/latest` automatically (quiet, once per hour) with release notes, progress bar, cancel, and in-app install.

## Install
1. Download `antigravity-mobile-sync-plugin.zip` and `antigravity-mobile.apk` from the Releases page.
2. Unzip the plugin into `~/.gemini/config/plugins/antigravity-mobile-sync` and restart Antigravity.
3. Install the APK on your Android phone and scan the pairing QR code at `http://127.0.0.1:47920/`.
