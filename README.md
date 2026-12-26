# Live Note — private shared page

A single live collaborative note for two or more browsers. Type or paste text, code, links, or paste an image/screenshot directly into the editor. Every shared image includes a **Download image** button beneath it on both computers. The page uses Yjs + Quill for concurrent editing and a Cloudflare Durable Object WebSocket relay for synchronization.

## Data and privacy

- The browser encrypts every Yjs update with AES-256-GCM before sending it.
- The encryption key is in the URL fragment (`#k=...`), which browsers do not send in HTTP/WebSocket requests.
- The Durable Object stores only encrypted update packets and relays ciphertext.
- The room expires after 24 hours without activity; its Durable Object storage is then deleted.
- Durable Objects are restricted to Cloudflare's EU jurisdiction. `weur` is also supplied as a best-effort location hint.
- The room link is a bearer secret. Anyone with the full link can read and edit the note. Keep it private.
- No D1 or R2 bucket is used by this version. The previously created D1 and R2 resources can remain idle until you choose to remove them.

This is not a security audit or a 100% security guarantee. Review and test before using sensitive information.

## Deploy the Worker

From `worker/` in PowerShell:

```powershell
npm install
npx wrangler login
npx wrangler deploy
```

The first deployment provisions the `LiveRoom` Durable Object namespace. Keep the Worker name `private-clipboard-api` so the endpoint remains `https://private-clipboard-api.quick-clipboard.workers.dev`.

## Deploy the frontend

Push the repository to GitHub `main`. The GitHub Actions workflow installs the frontend dependencies, builds the static site, and deploys `frontend/dist` to GitHub Pages.

The frontend expects the Worker endpoint in `frontend/config.js`.

## Use

1. Open `https://pratikmondal6.github.io/private-clipboard-secure/`.
2. A new room is generated automatically.
3. Click **Copy page link**.
4. Open that exact link on the other computer.
5. Type or paste text, or paste a screenshot with Ctrl+V.
6. Click **Download image** below any shared screenshot to save it on that computer.

No login or file picker is required.
