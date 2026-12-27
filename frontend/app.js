import * as Y from 'yjs';
import Quill from 'quill';
import { QuillBinding } from 'y-quill';
import 'quill/dist/quill.snow.css';
import './styles.css';

// A shared image is a single Quill embed containing the image and its own
// download control. The embed value is only the image data URL, so Yjs can
// synchronize it as ordinary JSON-compatible rich-text content.
const BlockEmbed = Quill.import('blots/block/embed');
class SharedImageBlot extends BlockEmbed {
  static blotName = 'shared-image';
  static tagName = 'figure';
  static className = 'shared-image';

  static create(value) {
    const node = super.create();
    const src = typeof value === 'string' ? value : value?.src;
    if (typeof src !== 'string' || !/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(src)) {
      throw new Error('Unsupported shared image format.');
    }

    node.setAttribute('contenteditable', 'false');
    const image = document.createElement('img');
    image.src = src;
    image.alt = 'Shared screenshot';
    image.loading = 'lazy';

    const actions = document.createElement('div');
    actions.className = 'shared-image-actions';

    const download = document.createElement('button');
    download.type = 'button';
    download.className = 'shared-image-download';
    download.textContent = 'Download image';
    download.setAttribute('aria-label', 'Download shared image');

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'shared-image-delete';
    remove.textContent = 'Delete image';
    remove.setAttribute('aria-label', 'Delete shared image');

    actions.append(download, remove);
    node.append(image, actions);
    return node;
  }

  static value(node) {
    return { src: node.querySelector('img')?.getAttribute('src') || '' };
  }
}
Quill.register(SharedImageBlot, true);

const $ = (id) => document.getElementById(id);
const MAX_UPDATE_BYTES = 2_500_000;
const MAX_ROOM_BYTES = 20 * 1024 * 1024;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 15000;

function bytesToB64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function b64UrlToBytes(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized + '='.repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
function randomBytes(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}
function randomId() { return bytesToB64Url(randomBytes(24)); }
function setMessage(text, kind = '') {
  const node = $('message');
  node.textContent = text;
  node.className = `message ${kind}`.trim();
}
function setStatus(text, connected = false) {
  $('connection-status').classList.toggle('connected', connected);
  $('connection-status').querySelector('span').textContent = text;
  $('sync-detail').textContent = connected ? 'Changes are syncing live' : 'Reconnecting…';
}
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / (1024 ** index);
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}
function renderUsage(usedBytes, limitBytes) {
  const used = Math.max(0, Number(usedBytes) || 0);
  const limit = Math.max(1, Number(limitBytes) || MAX_ROOM_BYTES);
  const percent = Math.min(100, (used / limit) * 100);
  const rounded = Math.round(percent);
  const track = $('usage-bar')?.parentElement;
  const bar = $('usage-bar');
  const value = $('usage-value');
  const warning = $('usage-warning');
  const limitLabel = $('usage-limit');
  if (!bar || !value || !warning || !track || !limitLabel) return;

  value.textContent = `${formatBytes(used)} / ${formatBytes(limit)}`;
  bar.style.width = `${percent}%`;
  track.setAttribute('aria-valuenow', String(rounded));
  track.setAttribute('aria-valuetext', `${formatBytes(used)} of ${formatBytes(limit)} used`);
  limitLabel.textContent = `${formatBytes(Math.max(0, limit - used))} remaining`;

  const card = bar.closest('.usage-card');
  card.classList.remove('usage-warning', 'usage-high', 'usage-critical');
  if (percent >= 100) {
    card.classList.add('usage-critical');
    warning.textContent = 'Page limit reached. Clear the page or create a new page before adding more.';
  } else if (percent >= 95) {
    card.classList.add('usage-critical');
    warning.textContent = 'Critical: less than 5% of this page’s storage remains.';
  } else if (percent >= 85) {
    card.classList.add('usage-high');
    warning.textContent = 'Strong warning: this page has used at least 85% of its storage.';
  } else if (percent >= 70) {
    card.classList.add('usage-warning');
    warning.textContent = 'Warning: this page has used at least 70% of its storage.';
  } else {
    warning.textContent = 'Page storage is within its limit.';
  }
}
function readRoomFromHash() {
  const params = new URLSearchParams(location.hash.slice(1));
  const room = params.get('r');
  const key = params.get('k');
  if (!room || !key || !/^[A-Za-z0-9_-]{32}$/.test(room) || !/^[A-Za-z0-9_-]{43}$/.test(key)) return null;
  return { room, key };
}
function createRoomLink() {
  const room = randomId();
  const key = bytesToB64Url(randomBytes(32));
  history.replaceState(null, '', `${location.pathname}${location.search}#${new URLSearchParams({ r: room, k: key })}`);
  return { room, key };
}
async function importRoomKey(keyText) {
  return crypto.subtle.importKey('raw', b64UrlToBytes(keyText), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
async function encryptUpdate(key, bytes) {
  const iv = randomBytes(12);
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes);
  return { iv: bytesToB64Url(iv), data: bytesToB64Url(new Uint8Array(encrypted)) };
}
async function decryptUpdate(key, packet) {
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64UrlToBytes(packet.iv) },
    key,
    b64UrlToBytes(packet.data)
  );
  return new Uint8Array(plain);
}
async function createRoomCapability(keyText, room) {
  // Derive an independent administrative capability; do not reuse the AES key.
  const material = await crypto.subtle.importKey(
    'raw',
    b64UrlToBytes(keyText),
    'HKDF',
    false,
    ['deriveKey']
  );
  const key = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new TextEncoder().encode(room),
      info: new TextEncoder().encode('live-note-admin-v1')
    },
    material,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`room-control:${room}`)
  );
  return bytesToB64Url(new Uint8Array(signature));
}

class LiveProvider {
  constructor(doc, room, key, onState, onCleared) {
    this.doc = doc;
    this.room = room;
    this.keyText = key;
    this.onState = onState;
    this.onCleared = onCleared;
    this.keyPromise = importRoomKey(key);
    this.capabilityPromise = createRoomCapability(key, room);
    this.socket = null;
    this.ready = false;
    this.closed = false;
    this.retry = RECONNECT_MIN_MS;
    this.reconnectTimer = null;
    this.pending = [];
    this.unacked = new Map();
    this.adminRequests = new Map();
    this.flushTimer = null;
    this.messageChain = Promise.resolve();
    this.generation = null;
    this.onDocUpdate = (update, origin) => {
      if (origin === this) return;
      this.pending.push(update);
      clearTimeout(this.flushTimer);
      this.flushTimer = setTimeout(() => this.flush(), 100);
    };
    doc.on('update', this.onDocUpdate);
    this.connect();
  }

  connect() {
    if (this.closed) return;
    const base = String(window.APP_CONFIG?.WS_BASE || '').replace(/\/$/, '');
    if (!base.startsWith('wss://')) {
      this.onState('Missing secure WebSocket address in config.js', false);
      return;
    }
    this.onState('Connecting…', false);
    const socket = new WebSocket(`${base}/ws/${this.room}`);
    this.socket = socket;
    socket.onopen = async () => {
      this.retry = RECONNECT_MIN_MS;
      try {
        const token = await this.capabilityPromise;
        if (socket.readyState === WebSocket.OPEN && this.socket === socket) {
          socket.send(JSON.stringify({ t: 'auth', token }));
        }
      } catch (error) {
        setMessage(error.message || 'Could not authenticate this page.', 'error');
        socket.close();
      }
    };
    socket.onmessage = (event) => {
      this.messageChain = this.messageChain.then(() => this.handleMessage(event.data)).catch((error) => {
        console.error('Live note message error', error);
        this.onState('Sync error — reconnecting', false);
      });
    };
    socket.onerror = () => this.onState('Connection problem…', false);
    socket.onclose = () => {
      this.ready = false;
      if (!this.closed) {
        this.onState('Connection lost — reconnecting…', false);
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => this.connect(), this.retry);
        this.retry = Math.min(this.retry * 1.8, RECONNECT_MAX_MS);
      }
    };
  }

  clearLocalDocument() {
    const sharedText = this.doc.getText('shared-note');
    this.pending.length = 0;
    this.unacked.clear();
    clearTimeout(this.flushTimer);
    if (sharedText.length) {
      this.doc.transact(() => sharedText.delete(0, sharedText.length), this);
    }
    this.onCleared?.();
  }

  async handleMessage(raw) {
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message.t === 'usage') {
      renderUsage(message.bytesUsed, message.limitBytes);
      return;
    }
    if (message.t === 'u') {
      const key = await this.keyPromise;
      const update = await decryptUpdate(key, message);
      Y.applyUpdate(this.doc, update, this);
      return;
    }
    if (message.t === 'ready') {
      if (this.generation !== null && Number(message.generation) !== this.generation) {
        this.clearLocalDocument();
        setMessage('This page was cleared on another computer.', 'success');
      }
      this.generation = Number(message.generation) || 0;
      this.ready = false;
      return;
    }
    if (message.t === 'synced') {
      this.ready = true;
      this.onState('Connected', true);
      for (const packet of this.unacked.values()) this.sendPacket(packet);
      if (this.pending.length) await this.flush();
      return;
    }
    if (message.t === 'clear') {
      renderUsage(0, MAX_ROOM_BYTES);
      this.clearLocalDocument();
      this.generation = Number(message.generation) || 0;
      setMessage('All text and images were cleared on every connected computer.', 'success');
      return;
    }
    if (message.t === 'admin-ack') {
      const pending = this.adminRequests.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.adminRequests.delete(message.id);
        pending.resolve(message.action);
      }
      return;
    }
    if (message.t === 'deleted') {
      renderUsage(0, MAX_ROOM_BYTES);
      this.clearLocalDocument();
      this.closed = true;
      this.ready = false;
      clearTimeout(this.reconnectTimer);
      clearTimeout(this.flushTimer);
      this.pending.length = 0;
      this.unacked.clear();
      this.onState('Page deleted', false);
      $('new-page').hidden = false;
      setMessage('This shared page and its stored data have been deleted. Create a new page to continue.', 'success');
      return;
    }
    if (message.t === 'expired') {
      renderUsage(0, MAX_ROOM_BYTES);
      this.clearLocalDocument();
      this.closed = true;
      this.ready = false;
      this.onState('Page expired', false);
      $('new-page').hidden = false;
      setMessage('This page expired after 72 hours without activity. Create a new page to continue.', 'error');
      return;
    }
    if (message.t === 'ack') {
      this.unacked.delete(message.id);
      return;
    }
    if (message.t === 'presence') {
      const count = Number(message.count) || 1;
      this.onState(`Connected · ${count} ${count === 1 ? 'device' : 'devices'}`, true);
      return;
    }
    if (message.t === 'error') {
      if (message.id && this.adminRequests.has(message.id)) {
        const pending = this.adminRequests.get(message.id);
        clearTimeout(pending.timer);
        this.adminRequests.delete(message.id);
        pending.reject(new Error(message.message || 'Page action failed.'));
      }
      if (message.fatal) {
        this.closed = true;
        this.ready = false;
        clearTimeout(this.reconnectTimer);
        $('new-page').hidden = false;
      }
      this.onState(message.message || 'Room error', false);
      setMessage(message.message || 'The shared page reported an error.', 'error');
    }
  }

  async admin(action) {
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) {
      throw new Error('Wait until the page is connected before using this action.');
    }
    // Drop edits not yet sent. Frames already sent are ordered before this
    // command and will be removed by clear/delete on the server.
    this.pending.length = 0;
    clearTimeout(this.flushTimer);
    const token = await this.capabilityPromise;
    const id = randomId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.adminRequests.delete(id);
        reject(new Error('The server did not confirm the action. Check the connection and try again.'));
      }, 10000);
      this.adminRequests.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify({ t: 'admin', id, action, token }));
      } catch (error) {
        clearTimeout(timer);
        this.adminRequests.delete(id);
        reject(error);
      }
    });
  }

  async flush() {
    if (!this.pending.length) return;
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) return;
    const updates = this.pending.splice(0);
    const merged = Y.mergeUpdates(updates);
    if (merged.byteLength > MAX_UPDATE_BYTES) {
      setMessage('This change is too large to sync. Try a smaller screenshot.', 'error');
      return;
    }
    const key = await this.keyPromise;
    const encrypted = await encryptUpdate(key, merged);
    const packet = { t: 'u', id: randomId(), ...encrypted };
    this.unacked.set(packet.id, packet);
    this.sendPacket(packet);
    if (this.pending.length) {
      clearTimeout(this.flushTimer);
      this.flushTimer = setTimeout(() => this.flush(), 100);
    }
  }

  sendPacket(packet) {
    if (this.socket?.readyState === WebSocket.OPEN && this.ready) {
      try { this.socket.send(JSON.stringify(packet)); } catch { /* reconnect will retry */ }
    }
  }

  destroy() {
    this.closed = true;
    this.doc.off('update', this.onDocUpdate);
    clearTimeout(this.flushTimer);
    clearTimeout(this.reconnectTimer);
    for (const pending of this.adminRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Page closed.'));
    }
    this.adminRequests.clear();
    this.socket?.close(1000, 'Page closed');
  }
}

async function compressImage(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext('2d', { alpha: false });
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  let blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.78));
  if (!blob) blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.78));
  if (!blob || blob.size > 1_800_000) throw new Error('Screenshot is too large after compression (maximum 1.8 MB).');
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function start() {
  if (!window.isSecureContext || !crypto?.subtle) {
    setStatus('HTTPS browser required', false);
    setMessage('Open this page using its HTTPS GitHub Pages address.', 'error');
    return;
  }
  let roomInfo = readRoomFromHash();
  if (!roomInfo) {
    roomInfo = createRoomLink();
    setMessage('New shared page created. Copy its link and open it on your other computer.', 'success');
  }

  renderUsage(0, MAX_ROOM_BYTES);
  const doc = new Y.Doc();
  const quill = new Quill('#editor', {
    theme: 'snow',
    placeholder: 'Click here and start typing. Paste text, code, links or a screenshot…',
    modules: {
      toolbar: '#toolbar',
      history: { delay: 500, maxStack: 100, userOnly: true }
    }
  });
  const sharedText = doc.getText('shared-note');
  const binding = new QuillBinding(sharedText, quill);
  const provider = new LiveProvider(doc, roomInfo.room, roomInfo.key, (text, connected) => {
    setStatus(text, connected);
    quill.enable(connected);
    $('clear-content').disabled = !connected;
    $('delete-page').disabled = !connected;
    if (connected) setMessage('', '');
  }, () => quill.getModule('history').clear());
  quill.enable(false);

  const pasteImage = async (file) => {
    try {
      setMessage('Preparing screenshot…');
      const dataUrl = await compressImage(file);
      if (!quill.isEnabled()) throw new Error('Wait for the connection before pasting an image.');
      const range = quill.getSelection(true) || { index: quill.getLength() - 1 };
      const change = quill.insertEmbed(range.index, 'shared-image', { src: dataUrl }, 'user');

      // A block embed can make Quill split the current paragraph, inserting an
      // extra newline BEFORE the image. Use the actual change, not range.index
      // + 1, which can land on the non-editable figure instead of after it.
      let afterImage = 0;
      for (const op of change.ops) {
        if (typeof op.retain === 'number') afterImage += op.retain;
        else if (typeof op.insert === 'string') afterImage += op.insert.length;
        else if (op.insert) {
          afterImage += 1;
          if (Object.hasOwn(op.insert, 'shared-image')) break;
        }
      }

      // Reuse the following editable line when one exists. If the image is
      // the last block (or immediately followed by another embed), create a
      // real paragraph through Quill so it also synchronizes through Yjs.
      const [nextLine] = quill.getLine(afterImage);
      if (afterImage >= quill.getLength() || nextLine instanceof BlockEmbed) {
        quill.insertText(afterImage, '\n', 'user');
      }
      quill.setSelection(afterImage, 0, 'api');
      setMessage('Screenshot added and syncing.', 'success');
    } catch (error) {
      setMessage(error.message || 'Could not paste this image.', 'error');
    }
  };

  quill.root.addEventListener('paste', (event) => {
    const items = Array.from(event.clipboardData?.items || []);
    const image = items.find((item) => item.type.startsWith('image/'));
    if (!image) return;
    const file = image.getAsFile();
    if (!file) return;
    event.preventDefault();
    event.stopPropagation();
    pasteImage(file);
  }, true);

  quill.root.addEventListener('drop', (event) => {
    const files = Array.from(event.dataTransfer?.files || []);
    const image = files.find((file) => file.type.startsWith('image/'));
    if (!image) return;
    event.preventDefault();
    pasteImage(image);
  });

  // Delegate image actions so they continue working for embeds received later
  // from another browser through the shared Yjs document.
  quill.root.addEventListener('click', (event) => {
    const downloadButton = event.target.closest('.shared-image-download');
    const deleteButton = event.target.closest('.shared-image-delete');
    if (!downloadButton && !deleteButton) return;
    event.preventDefault();
    event.stopPropagation();

    const figure = event.target.closest('.shared-image');
    if (deleteButton) {
      if (!window.confirm('Delete this screenshot from the shared page on both computers?')) return;
      const blot = figure ? Quill.find(figure) : null;
      if (!blot) {
        setMessage('Could not locate this image in the shared note.', 'error');
        return;
      }
      const index = quill.getIndex(blot);
      quill.deleteText(index, 1, 'user');
      setMessage('Image deleted from the shared page.', 'success');
      return;
    }

    const image = figure?.querySelector('img');
    const src = image?.getAttribute('src') || '';
    if (!src.startsWith('data:image/')) {
      setMessage('This shared image cannot be downloaded.', 'error');
      return;
    }

    const mime = src.slice(5, src.indexOf(';')).toLowerCase();
    const extension = ({
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'image/gif': 'gif'
    })[mime] || 'img';
    const link = document.createElement('a');
    link.href = src;
    link.download = `shared-image-${new Date().toISOString().replace(/[:.]/g, '-')}.${extension}`;
    document.body.append(link);
    link.click();
    link.remove();
    setMessage('Image download started.', 'success');
  }, true);

  $('copy-link').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      setMessage('Page link copied. Open this exact link on your other computer.', 'success');
    } catch {
      setMessage('Could not access clipboard. Copy the full browser address manually.', 'error');
    }
  });

  $('clear-content').addEventListener('click', async () => {
    if (!window.confirm('Clear ALL text and images from this shared page on every computer? This also deletes the stored encrypted update history. This cannot be undone.')) return;
    try {
      await provider.admin('clear');
      setMessage('Clear request confirmed. All connected computers will be emptied.', 'success');
    } catch (error) {
      setMessage(error.message || 'Could not clear the shared page.', 'error');
    }
  });

  $('delete-page').addEventListener('click', async () => {
    if (!window.confirm('Permanently delete this shared page and all its stored data? The invite link will stop working on every computer. This cannot be undone.')) return;
    try {
      await provider.admin('delete');
      setMessage('Page deletion confirmed.', 'success');
    } catch (error) {
      setMessage(error.message || 'Could not delete the shared page.', 'error');
    }
  });

  $('new-page').addEventListener('click', () => {
    history.replaceState(null, '', `${location.pathname}${location.search}`);
    location.reload();
  });

  window.addEventListener('beforeunload', () => {
    provider.destroy();
    binding.destroy();
    doc.destroy();
  });
}

start().catch((error) => {
  console.error(error);
  setStatus('Could not start', false);
  setMessage(error.message || 'Could not start the shared note.', 'error');
});
