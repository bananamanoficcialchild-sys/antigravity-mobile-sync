---
name: mobile-sync
description: Manage pairing, live bidirectional chat sync, remote tool approvals, and notifications between Windows Antigravity and the Google Antigravity Android app.
---

# Antigravity Mobile Sync

Use the `antigravity-mobile-sync` plugin tools and sidecar UI to pair and monitor the **Google Antigravity for Android** companion app.

## Available Capabilities

1. **QR Code & Pairing Management**:
   - Call `mobile_sync_get_pairing_info` to fetch the active LAN IP URLs, optional remote tunnel URL (Tailscale/Cloudflare), one-time rotated pairing code, and pending device requests.
   - Or open the **Mobile Sync** panel in Antigravity's Auxiliary Pane to scan the live QR code directly from the Android app.
2. **Device Approval & Revocation**:
   - Call `mobile_sync_list_devices` to inspect pending and approved phones.
   - Call `mobile_sync_approve_device` or `mobile_sync_revoke_device` to authorize or disconnect a phone.
3. **Live Bidirectional Chat & Tool Sync**:
   - Every Windows Antigravity conversation, transcript delta, thinking block, tool call, artifact, file diff, subagent, task log, workspace, and customization is synced over the LAN/tunnel WebSocket bridge (`ws://<host>:47920/ws`).
   - Offline-originated Android chats (Hybrid Gemini API fallback) automatically sync back into the Windows bridge upon reconnection.
4. **Push Notifications**:
   - Call `mobile_sync_push_notification` to send an immediate alert to paired Android devices.
