# Security notes

- Do not publish or paste a full room link in public. The URL fragment contains the room encryption key and is a bearer secret.
- The browser encrypts Yjs updates (including pasted image data) with AES-GCM before they reach the Worker.
- The image download button saves the already-decrypted image data locally in the receiving browser; it does not create a public image URL.
- The Worker validates the GitHub Pages Origin and routes a random room ID to an EU-jurisdiction Durable Object.
- The browser derives a separate HMAC room capability from the room key. It is sent over WSS for authentication and administrative actions; the Worker stores only its SHA-256 hash. The AES encryption key itself is never sent to the Worker.
- Durable Object storage contains encrypted packets, not plaintext note content.
- Rooms are deleted after 72 hours without a new connection or synced edit by a Durable Object alarm. Expiry is best-effort and may be delayed by platform scheduling.
- **Clear content** removes all encrypted update packets and resets the document for connected browsers. **Delete page** removes the packets, closes active connections, and leaves a small tombstone so the old invite cannot recreate the room.
- Deleting an individual image removes it from the shared document, but previous encrypted update packets containing that image can remain in room history until the room is cleared, deleted, or expires.
- Cloudflare can observe room identifiers, timing, connection metadata, and ciphertext sizes.
- A compromised GitHub account or malicious frontend update could expose the key in the browser. Enable GitHub account MFA and review changes before deploying.
- This project has not undergone an independent security audit. Do not treat it as suitable for highly sensitive data without review.

- The in-page usage meter reports only the current room's stored encrypted update bytes against the app's 20 MB per-room cap. It is not a Cloudflare account-wide quota or billing monitor.
