# Antigravity Mobile Sync Plugin

Bidirectional real-time sync bridge for **Google Antigravity (Windows)** and **Google Antigravity for Android**.

## Features
- **Live Chat & Transcript Sync**: Streams every Windows Antigravity conversation (`conversation_summaries.db` + `brain/` transcripts) in real time over WebSocket, hydrating full tool calls, thinking traces, and media.
- **QR Code Pairing & Rotated Secret Codes**: Zero-dependency QR generator inside the Antigravity 2.0 Auxiliary Pane (`Mobile Sync`), supporting one-click approval/revocation and optional Tailscale / Cloudflare Tunnel remote URLs.
- **Continue Desktop Chats from Phone**: Dispatches mobile prompts and attachments into Windows Antigravity via `agentapi`.
- **Full Auxiliary Sync**: Artifacts, git diffs (`Files Changed`), subagents, background task logs, projects, customizations (skills, rules, plugins, MCP), schedules, and remote `PreToolUse` Approve/Deny gating.

## Manual Standalone Launch
Run `start-sync-bridge.bat` or let Antigravity 2.0 launch the `mobile_sync` sidecar automatically.
Open `http://127.0.0.1:47920/` in your browser or Antigravity Auxiliary Pane to view the pairing QR code.
