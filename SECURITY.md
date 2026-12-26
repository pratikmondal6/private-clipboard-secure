# Security notes

## Cryptographic design

- Browser-generated 256-bit random AES key (`crypto.getRandomValues`).
- AES-GCM-256 through the browser Web Crypto API.
- Fresh 96-bit random IV for each metadata and payload encryption operation.
- Associated authenticated data binds ciphertext to protocol version, room ID, item ID and payload type.
- The AES key is kept in the URL fragment, not in the query string or path. URL fragments are not sent in HTTP requests or the Referer header by browsers. The page also sets `Referrer-Policy: no-referrer`.
- The server stores only a SHA-256 hash of a separately generated 256-bit room bearer token. That token authorizes API operations; it is not the AES encryption key.
- No third-party JavaScript dependencies or analytics are loaded.

## What this does and does not mean

This is application-layer encryption intended to keep stored content unreadable to someone who obtains only the storage objects/database. It is not a guarantee against a malicious or compromised website deployment. The browser must execute the frontend JavaScript to encrypt and decrypt data; whoever can alter that JavaScript could attempt to steal the key.

The invite URL contains both the room access token and the encryption key in its fragment. Anyone with the complete link has full room access. Treat it like a password. Do not send it through public channels or paste it into untrusted websites.

## Metadata

The API/database can see room IDs, token hashes, item IDs, encrypted metadata, ciphertext sizes, creation/expiry timestamps, and network metadata. Plain filenames, MIME types, text and file contents are encrypted before upload.

## Expiration and deletion

The Worker runs cleanup every 15 minutes. The scheduler can be delayed or fail, and provider-level backup/retention policies are outside this application's control. Manual deletion removes the active R2 objects and D1 rows, but is not a cryptographic proof of physical erasure from all provider systems.

## Before production

Review the code, test in a staging Cloudflare account, configure rate limits, secure the GitHub/Cloudflare accounts with passkeys or hardware security keys, and commission an independent security audit. Do not use this starter for regulated or highly sensitive data without that review.
