(() => {
  "use strict";

  // Best-effort frame busting; GitHub Pages does not let this project set all HTTP security headers.
  if (window.top !== window.self) window.top.location = window.self.location;

  const API_BASE = String(window.APP_CONFIG?.API_BASE || "").replace(/\/$/, "");
  const MAX_FILE_BYTES = 20 * 1024 * 1024 - 16;
  const POLL_MS = 4000;
  const $ = (id) => document.getElementById(id);
  const state = { roomId: null, token: null, key: null, busy: false, timer: null, knownIds: new Set() };

  function bytesToB64Url(bytes) {
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }
  function b64UrlToBytes(value) {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  }
  function randomBytes(length) {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return bytes;
  }
  function randomId() { return bytesToB64Url(randomBytes(16)); }
  function hex(bytes) { return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""); }
  async function sha256(bytes) { return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)); }
  async function importAesKey(raw) {
    return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  }
  function aad(roomId, itemId, part) {
    return new TextEncoder().encode(`private-clipboard:v1:${roomId}:${itemId}:${part}`);
  }
  async function encryptBytes(bytes, itemId, part) {
    const iv = randomBytes(12);
    const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(state.roomId, itemId, part), tagLength: 128 }, state.key, bytes);
    return { iv, ciphertext: new Uint8Array(encrypted) };
  }
  async function decryptBytes(ciphertext, iv, itemId, part) {
    const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad(state.roomId, itemId, part), tagLength: 128 }, state.key, ciphertext);
    return new Uint8Array(decrypted);
  }
  function setText(id, value) { $(id).textContent = value; }
  function setError(id, value = "") { setText(id, value); }
  function formatBytes(value) {
    if (!Number.isFinite(value)) return "";
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  }
  function formatDate(value) {
    try { return new Date(value * 1000).toLocaleString(); } catch { return ""; }
  }
  function parseInvite() {
    const params = new URLSearchParams(location.hash.replace(/^#/, ""));
    const roomId = params.get("r");
    const token = params.get("t");
    const key = params.get("k");
    if (!roomId || !token || !key) return null;
    if (!/^[A-Za-z0-9_-]{22}$/.test(roomId) || !/^[A-Za-z0-9_-]{43}$/.test(token) || !/^[A-Za-z0-9_-]{43}$/.test(key)) return null;
    return { roomId, token, key };
  }
  async function api(path, options = {}) {
    if (!API_BASE || API_BASE.includes("REPLACE-WITH-YOUR-WORKER")) throw new Error("Set API_BASE in frontend/config.js before using the app.");
    const headers = new Headers(options.headers || {});
    if (state.token) headers.set("Authorization", `Bearer ${state.token}`);
    if (options.json) headers.set("Content-Type", "application/json");
    const response = await fetch(`${API_BASE}${path}`, { ...options, headers, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" });
    if (!response.ok) {
      let message = `Request failed (${response.status})`;
      try { const body = await response.json(); if (body.error) message = body.error; } catch { /* ignore */ }
      throw new Error(message);
    }
    if (response.status === 204) return null;
    const type = response.headers.get("content-type") || "";
    return type.includes("application/json") ? response.json() : response.arrayBuffer();
  }

  async function createRoom() {
    setError("welcome-error");
    if (!window.isSecureContext || !crypto?.subtle) {
      setError("welcome-error", "This app requires a secure HTTPS page and a modern browser with Web Crypto.");
      return;
    }
    if (!API_BASE || API_BASE.includes("REPLACE-WITH-YOUR-WORKER")) {
      setError("welcome-error", "The backend is not configured yet. Follow the deployment steps in README.md.");
      return;
    }
    const roomId = randomId();
    const tokenBytes = randomBytes(32);
    const keyBytes = randomBytes(32);
    const token = bytesToB64Url(tokenBytes);
    const tokenHash = hex(await sha256(tokenBytes));
    try {
      const response = await fetch(`${API_BASE}/rooms`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomId, tokenHash }),
        cache: "no-store",
        credentials: "omit",
        referrerPolicy: "no-referrer"
      });
      if (!response.ok) {
        let message = `Could not create room (${response.status}).`;
        try { const body = await response.json(); if (body.error) message = body.error; } catch { /* ignore */ }
        throw new Error(message);
      }
      location.hash = new URLSearchParams({ r: roomId, t: token, k: bytesToB64Url(keyBytes) }).toString();
      await openRoom({ roomId, token, key: bytesToB64Url(keyBytes) });
    } catch (error) {
      setError("welcome-error", error.message || "Could not create room.");
    }
  }

  async function openRoom(invite) {
    state.roomId = invite.roomId;
    state.token = invite.token;
    state.key = await importAesKey(b64UrlToBytes(invite.key));
    $("welcome").classList.add("hidden");
    $("room").classList.remove("hidden");
    setText("room-status", "Encrypted room connected. Items expire 24 hours after upload.");
    setError("room-error");
    await refreshItems();
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(() => { if (!state.busy) refreshItems().catch((e) => setError("room-error", e.message)); }, POLL_MS);
  }

  async function uploadBytes(bytes, metadata) {
    if (!state.roomId || state.busy) return;
    if (bytes.byteLength > MAX_FILE_BYTES) throw new Error("Maximum file size is 20 MB.");
    state.busy = true;
    const itemId = randomId();
    try {
      const metaBytes = new TextEncoder().encode(JSON.stringify(metadata));
      const [meta, payload] = await Promise.all([encryptBytes(metaBytes, itemId, "meta"), encryptBytes(bytes, itemId, "data")]);
      const response = await fetch(`${API_BASE}/rooms/${state.roomId}/items`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${state.token}`,
          "Content-Type": "application/octet-stream",
          "X-Item-Id": itemId,
          "X-Meta-IV": bytesToB64Url(meta.iv),
          "X-Meta-Cipher": bytesToB64Url(meta.ciphertext),
          "X-Data-IV": bytesToB64Url(payload.iv)
        },
        body: payload.ciphertext,
        cache: "no-store",
        credentials: "omit",
        referrerPolicy: "no-referrer"
      });
      if (!response.ok) {
        let message = `Upload failed (${response.status}).`;
        try { const body = await response.json(); if (body.error) message = body.error; } catch { /* ignore */ }
        throw new Error(message);
      }
    } finally {
      state.busy = false;
    }
    await refreshItems();
  }

  async function shareText() {
    const text = $("text-input").value;
    if (!text.length) return;
    setText("upload-status", "Encrypting and sharing text…");
    try {
      const bytes = new TextEncoder().encode(text);
      await uploadBytes(bytes, { kind: "text", name: "Text snippet", mimeType: "text/plain;charset=utf-8", originalSize: bytes.byteLength, createdAt: Date.now() });
      $("text-input").value = "";
      setText("upload-status", "Text shared.");
    } catch (error) { setText("upload-status", error.message); }
  }

  async function shareFile(file) {
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) { setText("upload-status", `${file.name}: maximum file size is 20 MB.`); return; }
    setText("upload-status", `Encrypting ${file.name}…`);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      await uploadBytes(bytes, { kind: file.type.startsWith("image/") ? "image" : "file", name: file.name || "file", mimeType: file.type || "application/octet-stream", originalSize: file.size, createdAt: Date.now() });
      setText("upload-status", `${file.name} shared.`);
    } catch (error) { setText("upload-status", `${file.name}: ${error.message}`); }
  }

  async function refreshItems() {
    if (!state.roomId || state.busy) return;
    const result = await api(`/rooms/${state.roomId}/items`);
    const list = $("items-list");
    list.replaceChildren();
    if (!result.items?.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "No shared items yet. Add text, paste a screenshot or upload a file.";
      list.append(empty);
      return;
    }
    for (const item of result.items) {
      try {
        const metaCipher = b64UrlToBytes(item.metaCipher);
        const metaIv = b64UrlToBytes(item.metaIv);
        const plain = await decryptBytes(metaCipher, metaIv, item.id, "meta");
        const meta = JSON.parse(new TextDecoder().decode(plain));
        list.append(makeItemCard(item, meta));
      } catch {
        const errorCard = document.createElement("div");
        errorCard.className = "item-card";
        errorCard.textContent = "An item could not be decrypted. Check that both computers use the same invite link.";
        list.append(errorCard);
      }
    }
  }

  function makeItemCard(item, meta) {
    const card = document.createElement("article");
    card.className = "item-card";
    const icon = document.createElement("div");
    icon.className = "item-icon";
    icon.textContent = meta.kind === "text" ? "T" : meta.kind === "image" ? "▧" : "↧";
    const info = document.createElement("div");
    info.className = "item-info";
    const name = document.createElement("div");
    name.className = "item-name";
    name.textContent = String(meta.name || "Shared item");
    const details = document.createElement("div");
    details.className = "item-meta";
    details.textContent = `${formatBytes(Number(meta.originalSize ?? item.size))} · Added ${formatDate(item.createdAt)} · Expires ${formatDate(item.expiresAt)}`;
    info.append(name, details);
    const actions = document.createElement("div");
    actions.className = "item-actions";
    const openButton = document.createElement("button");
    openButton.className = "secondary-button";
    openButton.textContent = meta.kind === "text" ? "Copy text" : "Download";
    openButton.addEventListener("click", () => retrieveItem(item, meta));
    const deleteButton = document.createElement("button");
    deleteButton.className = "quiet-button";
    deleteButton.textContent = "Delete";
    deleteButton.addEventListener("click", async () => {
      if (!await confirmAction("Delete this item?", "This item will be removed from the room.")) return;
      try { await api(`/rooms/${state.roomId}/items/${item.id}`, { method: "DELETE" }); await refreshItems(); }
      catch (error) { setError("room-error", error.message); }
    });
    actions.append(openButton, deleteButton);
    card.append(icon, info, actions);
    return card;
  }

  async function retrieveItem(item, meta) {
    try {
      const ciphertext = new Uint8Array(await api(`/rooms/${state.roomId}/items/${item.id}`));
      const plaintext = await decryptBytes(ciphertext, b64UrlToBytes(item.dataIv), item.id, "data");
      if (meta.kind === "text") {
        await navigator.clipboard.writeText(new TextDecoder().decode(plaintext));
        setText("upload-status", "Text copied to clipboard.");
      } else {
        const blob = new Blob([plaintext], { type: meta.mimeType || "application/octet-stream" });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = String(meta.name || "download");
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
        setText("upload-status", `Downloaded ${meta.name || "file"}.`);
      }
    } catch (error) { setError("room-error", error.message); }
  }

  function confirmAction(title, message) {
    return new Promise((resolve) => {
      const dialog = $("confirm-dialog");
      setText("confirm-title", title);
      setText("confirm-message", message);
      const yes = $("confirm-yes");
      const onClose = () => { dialog.removeEventListener("close", onClose); resolve(dialog.returnValue === "confirm"); };
      dialog.addEventListener("close", onClose);
      dialog.showModal();
      yes.focus();
    });
  }

  async function deleteRoom() {
    if (!await confirmAction("Delete the entire room?", "All encrypted items and the room will be deleted. This cannot be undone.")) return;
    try {
      await api(`/rooms/${state.roomId}`, { method: "DELETE" });
      lockRoom();
      setError("welcome-error", "Room deleted.");
      $("welcome").classList.remove("hidden");
    } catch (error) { setError("room-error", error.message); }
  }

  function lockRoom() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
    state.roomId = null; state.token = null; state.key = null; state.knownIds.clear();
    history.replaceState(null, "", location.pathname + location.search);
    $("room").classList.add("hidden");
    $("welcome").classList.remove("hidden");
    $("items-list").replaceChildren();
    $("text-input").value = "";
    setText("room-status", "Locked.");
  }

  async function copyInvite() {
    try { await navigator.clipboard.writeText(location.href); setText("upload-status", "Invite link copied. Keep it private."); }
    catch { setText("upload-status", "Could not access the clipboard. Copy the full address from your browser."); }
  }

  document.addEventListener("paste", async (event) => {
    if (!state.roomId || state.busy) return;
    const items = Array.from(event.clipboardData?.items || []);
    const imageItem = items.find((item) => item.type.startsWith("image/"));
    if (imageItem) {
      const file = imageItem.getAsFile();
      if (file) { event.preventDefault(); await shareFile(new File([file], `pasted-screenshot-${Date.now()}.${file.type.split("/")[1] || "png"}`, { type: file.type })); }
    }
  });

  $("create-room").addEventListener("click", createRoom);
  $("send-text").addEventListener("click", shareText);
  $("file-input").addEventListener("change", async (event) => {
    for (const file of Array.from(event.target.files || [])) await shareFile(file);
    event.target.value = "";
  });
  $("drop-zone").addEventListener("click", (event) => { if (event.target.closest("button,label")) return; $("file-input").click(); });
  $("drop-zone").addEventListener("dragover", (event) => { event.preventDefault(); $("drop-zone").classList.add("dragging"); });
  $("drop-zone").addEventListener("dragleave", () => $("drop-zone").classList.remove("dragging"));
  $("drop-zone").addEventListener("drop", async (event) => {
    event.preventDefault(); $("drop-zone").classList.remove("dragging");
    for (const file of Array.from(event.dataTransfer?.files || [])) await shareFile(file);
  });
  $("copy-link").addEventListener("click", copyInvite);
  $("lock-room").addEventListener("click", lockRoom);
  $("delete-room").addEventListener("click", deleteRoom);
  $("refresh-items").addEventListener("click", () => refreshItems().catch((e) => setError("room-error", e.message)));

  (async () => {
    if (!window.isSecureContext || !crypto?.subtle) {
      setError("welcome-error", "A secure HTTPS page and a modern browser are required.");
      return;
    }
    const invite = parseInvite();
    if (invite) {
      try { await openRoom(invite); }
      catch (error) { setError("welcome-error", `Could not open room: ${error.message}`); lockRoom(); }
    }
  })();
})();
