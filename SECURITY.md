# Security notes

- Do not publish or paste a full room link in public. The URL fragment contains the room encryption key.
- The browser encrypts Yjs updates (including pasted image data) with AES-GCM before they reach the Worker.
- The image download button saves the already-decrypted image data locally in the receiving browser; it does not create a public image URL.
- The Worker validates the GitHub Pages Origin and routes a random room ID to an EU-jurisdiction Durable Object.
- Durable Object storage contains encrypted packets, not plaintext note content.
- Rooms are deleted after 24 hours of inactivity by a Durable Object alarm. Expiry is best-effort if the provider is unavailable.
- Cloudflare can observe room identifiers, timing, connection metadata, and ciphertext sizes.
- A compromised GitHub account or malicious frontend update could expose the key in the browser. Enable GitHub account MFA and review changes before deploying.
- This project has not undergone an independent security audit. Do not treat it as suitable for highly sensitive data without review.
