# Live Note --- Private, Real-Time Shared Notepad

A lightweight collaborative notepad for sharing text, code, links, and
pasted screenshots between computers in real time.

Open the same room link on two devices. Changes synchronize
automatically while both devices are connected. No user account, file
picker, or manual upload workflow is required.

> **Security statement:** Live Note is designed so that note content is
> encrypted in the browser before it is sent to the server. The server
> stores encrypted update packets rather than readable note content.
> This is a security design, not a guarantee of perfect security. The
> project has not undergone an independent penetration test or formal
> cryptographic audit. Do not use it for highly sensitive information
> until it has been independently reviewed.

## Contents

-   [Features](#features)
-   [Architecture overview](#architecture-overview)
-   [How synchronization works](#how-synchronization-works)
-   [Security and privacy model](#security-and-privacy-model)
-   [Room links and access control](#room-links-and-access-control)
-   [Data storage and retention](#data-storage-and-retention)
-   [Deletion behavior](#deletion-behavior)
-   [Usage limits and cost
    monitoring](#usage-limits-and-cost-monitoring)
-   [What this project does not
    guarantee](#what-this-project-does-not-guarantee)
-   [Technology stack](#technology-stack)
-   [Repository structure](#repository-structure)
-   [Deployment](#deployment)
-   [Using Live Note](#using-live-note)
-   [Security recommendations](#security-recommendations)

## Features

-   Live collaborative editing from multiple browsers.
-   Rich-text editing powered by Quill.
-   Concurrent editing and conflict merging powered by Yjs.
-   Paste text, source code, links, and screenshots directly into the
    editor.
-   Download a shared screenshot locally.
-   Delete an individual screenshot from the shared document.
-   Clear all text and images from the shared page.
-   Delete the entire page and invalidate its invite link.
-   Automatically expire inactive rooms after 72 hours.
-   Show the current room's stored encrypted-update usage.
-   Warn at 70%, 85%, and 95% of the room's 20 MiB storage limit.
-   No user account or application login.

Pasted screenshots are resized so the longest side is at most 1,600
pixels and converted to WebP where supported, with JPEG as a fallback.
The compressed image limit is 1.8 MB.

Live Note is a shared notepad, not a general-purpose cloud drive. It
does not provide arbitrary document or file uploads.

## Architecture overview

The current version uses:

-   **GitHub Pages** to serve the static frontend.
-   **Cloudflare Workers** as the secure WebSocket entry point.
-   **Cloudflare Durable Objects** to coordinate each room, relay live
    updates, and store encrypted update packets.
-   **EU Durable Object jurisdiction** for room storage placement.
-   **WSS (WebSocket Secure)** to transport messages between browsers
    and the Worker.
-   **Yjs + Quill** for collaborative rich-text editing.

The current version does **not** use the D1 database or R2 bucket
created during an earlier version of the project. Those resources are
not referenced by the current Worker configuration.

### High-level data flow

``` mermaid
flowchart TB
    A["Computer A<br/>Browser + Quill + Yjs"]
    B["Computer B<br/>Browser + Quill + Yjs"]
    GH["GitHub Pages<br/>Static frontend"]
    W["Cloudflare Worker<br/>Origin check + room routing"]
    DO["EU-jurisdiction Durable Object<br/>WebSocket relay + encrypted update storage"]

    GH --> A
    GH --> B
    A <-->|"WSS: encrypted Yjs updates"| W
    B <-->|"WSS: encrypted Yjs updates"| W
    W <-->|"Room-specific connection"| DO
```

The computers do not establish a direct peer-to-peer WebRTC connection.
Both browsers connect to the Cloudflare Worker over secure WebSockets.
The Worker routes each room to its Durable Object, which relays
encrypted updates to the other connected browsers.

### Main components

  -----------------------------------------------------------------------
  Component                           Responsibility
  ----------------------------------- -----------------------------------
  GitHub Pages                        Hosts the public static application
                                      files.

  Browser frontend                    Displays the editor, creates room
                                      credentials, encrypts and decrypts
                                      updates, and handles screenshots.

  Quill                               Provides the rich-text editor.

  Yjs                                 Produces and merges collaborative
                                      document updates, including
                                      concurrent edits.

  Cloudflare Worker                   Checks the expected browser Origin
                                      and routes a room to its Durable
                                      Object.

  Durable Object                      Authenticates room connections,
                                      stores encrypted update packets,
                                      broadcasts updates, tracks room
                                      usage, and handles expiry and
                                      deletion.

  WebSocket Secure                    Provides an encrypted transport
                                      connection between each browser and
                                      the Worker.
  -----------------------------------------------------------------------

## How synchronization works

1.  A browser opens the Live Note website.
2.  If the URL does not contain a valid room link, the browser generates
    a new random room identifier and encryption key.
3.  The browser creates a Yjs document and binds it to the Quill editor.
4.  The browser connects to the Worker using WSS.
5.  The browser derives a separate room-control capability from the room
    key.
6.  The Worker routes the room identifier to an EU-jurisdiction Durable
    Object.
7.  The browser authenticates the room connection using the derived
    capability.
8.  When the document changes, Yjs creates an update. The browser
    encrypts that update before sending it.
9.  The Durable Object stores the encrypted packet and relays it to
    connected peers.
10. Receiving browsers decrypt the update locally and apply it to their
    Yjs document.

Yjs is designed to merge concurrent edits, so two connected computers
can type at the same time without relying on one computer being the
permanent owner of the document.

## Security and privacy model

### 1. Client-side content encryption

The browser uses the Web Crypto API and **AES-256-GCM** to encrypt Yjs
document updates before transmission.

-   A fresh random 256-bit room encryption key is generated in the
    browser.
-   The key is imported as a non-extractable AES-GCM CryptoKey for
    encryption and decryption operations.
-   Each encrypted update uses a fresh random 96-bit initialization
    vector (IV).
-   AES-GCM provides confidentiality and integrity protection for the
    encrypted update.
-   The browser decrypts received updates locally before applying them
    to the editor.

The AES encryption key is not sent to the Worker. The Worker receives
encrypted update packets and cannot decrypt note content using the
information stored by this application.

### 2. Room key and URL fragment

The room link contains:

-   A random room identifier.
-   The room encryption key.

These values are placed in the URL fragment, after the `#` character.
Browsers do not automatically include URL fragments in HTTP requests or
WebSocket handshake requests.

The frontend JavaScript can read the fragment because it needs the key
to encrypt and decrypt the document.

**The full room link is a secret.** Anyone who obtains it can access the
shared page, decrypt its contents, edit it, clear it, or delete it. Do
not publish it, send it to untrusted people, or paste it into public
issue trackers.

The link may remain in browser history, synced browser history,
clipboard history, screenshots, or password/link-sharing tools. Treat it
like a password.

### 3. Separate room-control capability

The browser derives a separate administrative capability using
HKDF-SHA-256 and HMAC-SHA-256.

This capability is separate from the AES encryption key. It is sent over
the WSS connection for room authentication and administrative
operations.

The Worker hashes the supplied capability with SHA-256 and stores the
hash for comparison. It does not store the raw capability or the AES
encryption key.

The capability allows the application to authorize room operations such
as clearing or deleting a page. A person with the full invite link can
derive the same capability, which is why the invite link must remain
private.

### 4. Transport encryption

The browser connects to the Worker using `wss://`, the secure WebSocket
protocol. HTTPS/WSS protects traffic in transit between the browser and
Cloudflare.

Transport encryption and application-level encryption serve different
purposes:

-   WSS protects the network connection.
-   AES-256-GCM protects the note updates themselves, including when the
    encrypted packets are stored by the Durable Object.

### 5. EU data placement

The Worker routes room identifiers through Cloudflare's Durable Object
EU jurisdiction API:

``` js
const euRooms = env.ROOMS.jurisdiction('eu');
const id = euRooms.idFromName(roomId);
const room = euRooms.get(id, { locationHint: 'weur' });
```

The `eu` jurisdiction is the data-placement restriction used for the
Durable Object. `weur` is a Western Europe location hint; it is not a
promise of storage in a particular country or city.

This does not mean every item of Cloudflare service metadata, network
telemetry, or account information is necessarily stored only in the EU.
Review Cloudflare's current contractual and privacy documentation for
the provider-level details.

### 6. What the service provider can see

The Worker and Cloudflare infrastructure necessarily process some
connection and routing information. This can include:

-   Room identifiers used in WebSocket paths.
-   Connection times and activity patterns.
-   Network and request metadata.
-   Encrypted packet sizes and timing.
-   The separate room-control capability while it is being
    authenticated.

The application is designed not to send plaintext note content or the
AES encryption key to the Worker. The Durable Object stores encrypted
update packets, not readable text or screenshots.

## Room links and access control

Live Note does not use accounts, passwords, or email-based
authentication.

Access is controlled by possession of the complete room link. This is a
bearer-link model:

-   Anyone with the full link can access that room.
-   There is no separate per-user permission system.
-   Anyone with the link can edit the note.
-   Anyone with the link can clear or delete the page.
-   Deleting the page invalidates the old room link.
-   Creating a new page generates a new room identifier and key.

The Worker also checks that the request Origin matches the configured
GitHub Pages origin. This is an additional browser-origin restriction,
not a replacement for room authentication. Origin headers should not be
treated as a secret or as strong authentication against custom clients.

## Data storage and retention

### Where data is stored

  -----------------------------------------------------------------------
  Data                                Location
  ----------------------------------- -----------------------------------
  Static frontend code                GitHub Pages

  Worker code and routing             Cloudflare Workers
  configuration                       

  Encrypted room update packets       EU-jurisdiction Durable Object
                                      storage

  AES encryption key                  In the browser, in the room URL
                                      fragment and runtime

  Plaintext note while editing        Browser memory and rendered editor
  -----------------------------------------------------------------------

The application code does not intentionally write note content to
`localStorage` or `IndexedDB`. While a page is open, the browser must
hold plaintext in memory to display and edit it.

The current application does not use the earlier D1 database or R2
bucket.

### 72-hour inactivity expiry

A room is configured to expire **72 hours after the latest successful
room connection or accepted synchronized edit**.

The Durable Object schedules an alarm for the expiry time. When the
alarm runs, it deletes the stored update packets and marks the room as
expired.

Expiry is best-effort: platform alarm scheduling and execution can be
delayed. Do not treat the 72-hour setting as a guaranteed exact-time
forensic deletion service.

A room that is still open but has no new connection or synchronized edit
can still expire after the inactivity period.

## Deletion behavior

### Delete an individual image

The image is removed from the shared Yjs document and the deletion
synchronizes to connected computers.

However, earlier encrypted Yjs update packets that contained that image
may remain in the room's stored update history. They are removed when
the page is cleared, deleted, or expires.

### Clear content

The **Clear content** action:

-   Removes all stored encrypted update packets for the room.
-   Resets the shared document on connected computers.
-   Resets the room's usage counter.
-   Keeps the room credentials so the same link can be used again.
-   Starts a new 72-hour inactivity period.

This operation cannot be undone.

### Delete page

The **Delete page** action:

-   Removes the stored encrypted update packets.
-   Closes connected room sockets.
-   Marks the room as expired with a small tombstone.
-   Prevents the old invite link from recreating the room.

A new page must be created to continue sharing.

Deleting content from the application does not delete copies that
another participant has already downloaded, copied, photographed, or
otherwise saved outside the application. It is also not a guarantee of
immediate erasure from every provider-level backup or infrastructure
system.

## Usage limits and cost monitoring

### Per-room application limit

The current Worker enforces a **20 MiB per-room limit** on stored
encrypted update packets.

The page usage meter reports the encrypted update bytes stored for the
current room. It displays warnings at:

-   70% --- Warning.
-   85% --- Strong warning.
-   95% --- Critical warning.
-   100% --- Page limit reached; new updates are rejected.

This is a per-room application limit. It is not a measurement of the
complete rendered document size, and it is not an account-wide
Cloudflare usage meter. Repeated edits can create additional stored
update history even if the visible note later becomes shorter.

Clearing the page removes stored update packets and resets the room
usage counter.

### Cloudflare account-wide limits

The in-page meter does **not** read Cloudflare account-wide usage,
Workers requests, Durable Object requests, compute, platform storage, or
billing.

It does not guarantee a warning before an account-level free-plan quota
is reached. Check the Cloudflare Dashboard for current usage and billing
information. Cloudflare plan allowances and prices can change.

No Cloudflare API token is included in the frontend configuration.

## What this project does not guarantee

Live Note is a personal convenience tool, not a certified secure
messaging or document-management product.

Important limitations:

1.  **No 100% security guarantee.** No web application can honestly
    promise perfect security.
2.  **No independent security audit.** The included automated smoke
    tests are not a penetration test or formal cryptographic review.
3.  **The room link is the access credential.** Anyone with the full
    link can read and control the room.
4.  **Endpoint security matters.** Malware, a compromised browser,
    malicious browser extensions, screen capture, clipboard history, or
    another person using an unlocked computer may expose plaintext or
    the room link.
5.  **Frontend integrity matters.** A compromised GitHub account,
    repository, dependency, or deployment pipeline could publish
    malicious JavaScript that reads the key or plaintext in the browser.
6.  **Provider metadata remains visible.** Cloudflare can process
    connection metadata, room identifiers, timing, and ciphertext sizes.
7.  **Availability is not guaranteed.** Network restrictions, browser
    sleep, service incidents, platform limits, or free-plan quotas can
    interrupt synchronization.
8.  **Deletion has limits.** Application deletion removes the data from
    the room's active Durable Object storage, but cannot recall
    downloaded copies or promise forensic erasure from all provider
    infrastructure.
9.  **No account-wide quota warning.** The usage meter covers one room
    only.
10. **No user-level permissions.** Everyone with the room link has the
    same room-level access.

For highly confidential business data, credentials, personal identity
documents, financial records, medical information, or regulated data,
use an organization-approved service with appropriate access controls
and an independent security review.

## Technology stack

  -----------------------------------------------------------------------
  Layer                               Technology
  ----------------------------------- -----------------------------------
  Frontend hosting                    GitHub Pages

  Frontend language                   JavaScript

  Editor                              Quill 2

  Collaborative document model        Yjs

  Quill/Yjs integration               y-quill

  Frontend build                      esbuild

  Browser cryptography                Web Crypto API

  Content encryption                  AES-256-GCM

  Room capability derivation          HKDF-SHA-256 + HMAC-SHA-256

  Transport                           WSS

  Backend                             Cloudflare Workers

  Live room state and storage         Cloudflare Durable Objects
                                      (SQLite-backed class)

  Backend deployment                  Wrangler

  Frontend deployment                 GitHub Actions
  -----------------------------------------------------------------------

## Repository structure

``` text
live-shared-notepad/
├── frontend/
│   ├── index.html
│   ├── config.js
│   ├── package.json
│   ├── build.mjs
│   └── src/
│       ├── app.js
│       └── styles.css
├── worker/
│   ├── wrangler.toml
│   ├── package.json
│   ├── src/
│   │   └── index.js
│   └── test/
│       └── smoke.mjs
├── .github/
│   └── workflows/
│       └── pages.yml
├── README.md
└── SECURITY.md
```

## Deployment

### Prerequisites

-   A GitHub account and repository.
-   A Cloudflare account with Workers and Durable Objects enabled.
-   Node.js and npm.
-   Wrangler CLI access to the correct Cloudflare account.

### Deploy the Worker

From the `worker/` directory:

``` powershell
npm install
npx wrangler login
npm test
npx wrangler deploy
```

The Worker configuration defines the Durable Object binding and the EU
jurisdiction. The first deployment provisions the Durable Object
namespace.

The configured Worker name is `private-clipboard-api`. The frontend
WebSocket endpoint is configured in `frontend/config.js`.

### Deploy the frontend

Push the repository to the `main` branch. The GitHub Actions workflow:

1.  Checks out the repository.
2.  Installs the frontend dependencies.
3.  Builds the static frontend into `frontend/dist`.
4.  Publishes `frontend/dist` to GitHub Pages.

The frontend configuration contains only the public WSS endpoint. Do not
put encryption keys, Cloudflare API tokens, or other secrets in
`frontend/config.js`.

### Current project addresses

-   Website: <https://pratikmondal6.github.io/private-clipboard-secure/>
-   GitHub repository:
    <https://github.com/pratikmondal6/private-clipboard-secure>
-   Worker endpoint:
    `wss://private-clipboard-api.quick-clipboard.workers.dev`

If the Worker name, account subdomain, GitHub Pages origin, or
repository changes, update the corresponding configuration before
deploying.

## Using Live Note

1.  Open the website on the first computer.
2.  Wait until the connection status reports that it is connected.
3.  Click **Copy page link**.
4.  Open that exact link on the second computer.
5.  Wait until the second computer is connected.
6.  Type or paste text into the editor. Changes synchronize live.
7.  Paste a screenshot with `Ctrl+V`. It appears in the shared note.
8.  Use **Download image** to save a screenshot locally.
9.  Use **Delete image** to remove an individual screenshot from the
    shared document.
10. Use **Clear content** to empty the room while keeping the same link.
11. Use **Delete page** to invalidate the link and remove the room's
    stored data.

Keep the room link private. If it is exposed, delete the page and create
a new one.

## Security recommendations

-   Enable multi-factor authentication on GitHub and Cloudflare.
-   Protect the GitHub repository and review changes before deploying.
-   Keep dependencies updated and review dependency changes.
-   Do not commit API tokens, passwords, room links, or encryption keys.
-   Do not share a room link in a public issue, public chat, or public
    documentation.
-   Use a separate room for different sharing purposes.
-   Delete a room when it is no longer needed.
-   Check Cloudflare account-wide usage and billing separately from the
    page usage meter.
-   Test the current deployed frontend and Worker together after every
    release.
-   Arrange an independent security review before using the application
    for sensitive information.

------------------------------------------------------------------------

**Project status:** Personal-use starter project. Automated smoke tests
cover the Worker health route, Origin restriction, room authentication,
encrypted update storage flow, synchronization messages, room usage
limit, clear operation, delete operation, and expiry scheduling. These
tests do not replace browser-based end-to-end testing or an independent
security audit.
