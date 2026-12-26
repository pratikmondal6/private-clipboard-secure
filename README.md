# Live Note — private shared page

A single live collaborative note for two or more browsers. Type or paste text, code, links, or paste a screenshot directly into the editor. Text and images synchronize live using Yjs + Quill over a Cloudflare Durable Object WebSocket relay.

## Features

- Live collaborative editing from both computers at the same time.
- Paste screenshots with `Ctrl+V`; images appear inside the note.
- A live page-storage meter shows encrypted update storage against the page's 20 MB limit, with warnings at 70%, 85%, and 95%.
- Download or delete an individual shared image.
- **Clear content** removes all text, images, and stored encrypted update history for the room, on every connected computer.
- **Delete page** permanently invalidates the invite link and deletes the room's stored content.
- **New page** creates a fresh room after deletion or expiry.
- No account, file picker, or manual upload workflow.

## Usage meter and free-plan limits

The in-page meter reports the encrypted update bytes stored for the current room against its 20 MB application limit. It warns at 70%, 85%, and 95%, and shows when the page limit is reached. This is **not** an account-wide Cloudflare usage meter: it cannot see requests, compute, storage, or usage from other Workers/ Durable Objects in the Cloudflare account, and it does not predict billing or guarantee a warning before a platform quota is reached. Check the Cloudflare Dashboard for account-wide usage and billing. No Cloudflare API token is placed in the browser.

## Data and privacy

- The browser encrypts every Yjs update with AES-256-GCM before sending it.
- The encryption key is in the URL fragment (`#k=...`), which browsers do not send in HTTP/WebSocket requests.
- A separate HMAC-derived room capability is sent over the secure WebSocket connection. The Worker stores only its SHA-256 hash and uses it to authorize clear/delete actions; it does not receive the AES encryption key.
- The Durable Object stores only encrypted update packets, not plaintext note content.
- Rooms expire **72 hours after the last connection or synced edit**. A Durable Object alarm deletes the stored updates; expiry is best-effort and may be delayed by platform scheduling.
- Clearing the page immediately deletes the room's stored encrypted update history and resets the shared document on connected browsers.
- Deleting the page deletes the stored updates and leaves a small tombstone so the old invite link cannot recreate the room.
- Durable Objects are restricted to Cloudflare's EU jurisdiction. `weur` is also supplied as a best-effort location hint.
- The room link is a bearer secret. Anyone with the full link can read and edit the note and can clear or delete it. Keep it private.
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
6. Use **Download image** or **Delete image** under a screenshot.
7. Use **Clear content** to empty the shared page on every computer, or **Delete page** to invalidate the link and remove stored room data.

No login or file picker is required.
