# Private Clipboard (GitHub Pages + Cloudflare)

A small, account-free clipboard/file room for moving text, code, screenshots and files between computers. Content and filenames are encrypted in the browser with AES-256-GCM before the encrypted bytes are sent to the backend.

> **Security status:** This is a security-conscious starter, not a professionally audited product. It cannot be called 100% secure. Do not use it for passwords, recovery codes, confidential company data or regulated information until you have arranged an independent security review.

## What is stored where?

- **GitHub Pages:** static HTML, CSS and JavaScript only.
- **Cloudflare D1:** room ID, a SHA-256 hash of the random room access token, encrypted item metadata, sizes and timestamps. Create D1 with the `eu` jurisdiction.
- **Cloudflare R2:** encrypted file/text payloads. The setup uses a `weur` (Western Europe) location hint; Cloudflare describes location hints as best-effort, not a guarantee of an exact country.
- **Browser only:** the AES-256 encryption key. It is in the URL fragment (`#...`), which browsers do not send in HTTP requests. The complete invite link is a bearer secret: anyone who gets it can access the room.

Cloudflare can still observe connection metadata such as IP address, room ID, timing and ciphertext size. The application does not send plaintext content, filenames or the AES key to the API.

## Features and limits in this starter

- No ChatGPT, Google or application account login.
- Create a random private room and share its invite link.
- Text and source-code snippets.
- File upload, drag-and-drop and screenshot paste with Ctrl+V.
- Copy text or download files on the other computer.
- Polling-based updates approximately every 4 seconds.
- AES-256-GCM with a fresh random 96-bit IV per encrypted payload and encrypted metadata.
- 20 MB maximum per item, 100 MB total per room, 500 items per room.
- Items expire 24 hours after upload. Scheduled cleanup runs every 15 minutes, so expiry is best-effort rather than an exact deletion deadline.

## 1. Create Cloudflare resources

Install Node.js 20+ and Wrangler:

```bash
npm install --global wrangler
wrangler login
```

From the `worker` directory, create a D1 database restricted to the EU:

```bash
cd worker
wrangler d1 create private-clipboard --jurisdiction=eu
```

Copy the returned database ID into `worker/wrangler.toml` at `database_id`.

Create the R2 bucket with a Western Europe location hint:

```bash
wrangler r2 bucket create private-clipboard-blobs --location weur
```

The `weur` hint is not a guarantee that every object is stored in Germany. D1's `eu` jurisdiction restricts the D1 database to the EU, not to Germany specifically. If exact Germany-only hosting is mandatory, use a German-hosted server/storage provider instead and accept that it will not be the same free-tier setup.

## 2. Configure the API origin

Edit `worker/wrangler.toml`:

- Set `APP_ORIGIN` to your GitHub Pages **origin only**, without a path.
- Replace `database_id` with the ID from the D1 creation command.
- Keep the bucket name aligned with the R2 bucket you created.

Examples of a GitHub Pages origin:

- User site: `https://YOUR-USERNAME.github.io`
- Project site: also `https://YOUR-USERNAME.github.io` (the repository path is not part of the origin).

Apply the D1 migration and deploy the Worker:

```bash
wrangler d1 migrations apply DB --remote
wrangler deploy
```

If your binding name is `DB`, the migration command above uses that binding. Copy the deployed Worker URL, for example `https://private-clipboard-api.YOUR-ACCOUNT.workers.dev`.

## 3. Point the frontend to your Worker

Edit `frontend/config.js` and set:

```js
window.APP_CONFIG = {
  API_BASE: "https://YOUR-WORKER.YOUR-ACCOUNT.workers.dev/api"
};
```

The frontend CSP currently allows `https://*.workers.dev`. If you use a custom API hostname outside `workers.dev`, update the `connect-src` value in `frontend/index.html` to that exact hostname.

## 4. Publish the frontend on GitHub Pages

1. Create a GitHub repository and upload this project, preserving the `.github/workflows/pages.yml` file.
2. Push the default branch as `main` (or edit the workflow branch name).
3. In repository Settings → Pages, select **GitHub Actions** as the build/deployment source.
4. The workflow publishes only the `frontend` folder.
5. Open the published HTTPS page and create a room.

For GitHub Free, Pages is available for public repositories. Review GitHub's current Pages plan rules before choosing a private repository.

## 5. Test before using real data

Run the Worker route smoke test from the `worker` directory (Node.js 20+):

```bash
npm test
```

This uses in-memory D1/R2 mocks. It is not a live Cloudflare deployment test or a security audit.

1. Open the site on Computer A and create a room.
2. Copy the complete invite link using the button.
3. Open it on Computer B.
4. Share a harmless test string, a small image and a small file.
5. Confirm that Computer B can copy/download them.
6. Delete the room and confirm it disappears.
7. Check the Cloudflare dashboard: R2 objects should be ciphertext blobs; D1 metadata fields should contain encrypted metadata, not filenames or text.

Do not test with secrets or confidential files.

## Security checklist before real use

- Enable phishing-resistant 2FA/passkeys on GitHub and Cloudflare.
- Keep the repository private if your GitHub plan permits Pages for private repos; otherwise remember that the frontend source is public. The source contains no encryption keys or API secrets.
- Protect `main` with branch protection and review all changes to frontend JavaScript and deployment workflows.
- Do not add analytics, ads, third-party scripts, remote fonts or browser extensions that can read clipboard contents.
- Configure Cloudflare WAF/rate limits for room creation and API requests to reduce automated abuse.
- Set a Cloudflare Workers spending limit and monitor R2/D1 usage.
- Never post invite links publicly. Anyone with the full link can read, add and delete room items.
- Keep a copy of the invite link. There is no password reset or recovery; losing the link means losing access to the encryption key.
- Arrange an independent security review before storing sensitive or business-confidential material.

## Threat model and limitations

This design is intended to protect content at rest from someone who obtains only the D1/R2 storage data. The API does not possess the AES key, so a storage-only compromise should expose ciphertext, not plaintext.

It does **not** protect against:

- A compromised GitHub account/repository, Cloudflare account, deployment workflow, DNS or frontend JavaScript. Malicious frontend code could steal a key when a user opens the invite link.
- Malware, malicious browser extensions, keyloggers, clipboard managers or someone with access to an unlocked computer.
- Anyone who obtains the full invite link.
- Traffic analysis: provider operators can see IPs, request timing, room IDs and encrypted object sizes.
- Denial of service, deletion by an attacker who has the invite link, or provider outages.
- Provider-level backups, internal retention or legal obligations. App-level deletion is not proof of immediate physical erasure from every backup.

The 24-hour cleanup is periodic and best-effort. Do not describe it as guaranteed secure erasure.
