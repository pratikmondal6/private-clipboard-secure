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

    const download = document.createElement('button');
    download.type = 'button';
    download.className = 'shared-image-download';
    download.textContent = 'Download image';
    download.setAttribute('aria-label', 'Download shared image');

    node.append(image, download);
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

class LiveProvider {
  constructor(doc, room, key, onState) {
    this.doc = doc;
    this.room = room;
    this.keyText = key;
    this.onState = onState;
    this.keyPromise = importRoomKey(key);
    this.socket = null;
    this.ready = false;
    this.closed = false;
    this.retry = RECONNECT_MIN_MS;
    this.reconnectTimer = null;
    this.pending = [];
    this.unacked = new Map();
    this.flushTimer = null;
    this.messageChain = Promise.resolve();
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
    socket.onopen = () => { this.retry = RECONNECT_MIN_MS; };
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

  async handleMessage(raw) {
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message.t === 'u') {
      const key = await this.keyPromise;
      const update = await decryptUpdate(key, message);
      Y.applyUpdate(this.doc, update, this);
      return;
    }
    if (message.t === 'ready') {
      this.ready = true;
      this.onState('Connected', true);
      for (const packet of this.unacked.values()) this.sendPacket(packet);
      if (this.pending.length) await this.flush();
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
      this.onState(message.message || 'Room error', false);
      setMessage(message.message || 'The shared page reported an error.', 'error');
    }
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
    if (connected) setMessage('', '');
  });
  quill.enable(false);

  const pasteImage = async (file) => {
    try {
      setMessage('Preparing screenshot…');
      const dataUrl = await compressImage(file);
      const range = quill.getSelection(true) || { index: quill.getLength() - 1 };
      quill.insertEmbed(range.index, 'shared-image', { src: dataUrl }, 'user');
      quill.setSelection(range.index + 1, 0, 'silent');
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

  // Delegate clicks so the download control keeps working for images that
  // arrive later from another browser through the shared Yjs document.
  quill.root.addEventListener('click', (event) => {
    const button = event.target.closest('.shared-image-download');
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();

    const image = button.closest('.shared-image')?.querySelector('img');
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
