import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  downloadMediaMessage,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import QRCode from 'qrcode';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_ROOT = path.join(__dirname, '.auth');

// Load ../.env.local if present so BRIDGE_SHARED_SECRET / PORT work without extra flags
function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(path.join(__dirname, '..', '.env.local'));
loadEnvFile(path.join(__dirname, '.env'));

const PORT = Number(process.env.BRIDGE_PORT || 3001);
const HOST = process.env.BRIDGE_HOST || '127.0.0.1';
const SHARED_SECRET = process.env.BRIDGE_SHARED_SECRET || '';
const WACRM_URL = (process.env.WACRM_URL || process.env.NEXT_PUBLIC_SITE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const WEBHOOK_URL = `${WACRM_URL}/api/whatsapp/bridge/webhook`;

if (!SHARED_SECRET) {
  console.error('[bridge] Missing BRIDGE_SHARED_SECRET in environment / .env.local');
  process.exit(1);
}

const logger = pino({ level: process.env.BRIDGE_LOG_LEVEL || 'warn' });

/** @type {Map<string, SessionState>} */
const sessions = new Map();

/**
 * @typedef {Object} SessionState
 * @property {string} accountId
 * @property {'disconnected'|'connecting'|'qr_pending'|'connected'} status
 * @property {string|null} qrDataUrl
 * @property {string|null} phoneNumber
 * @property {string|null} displayName
 * @property {boolean} syncHistory
 * @property {boolean} syncOwnMessages
 * @property {boolean} syncMedia
 * @property {number} historySyncedCount
 * @property {number} historyChatsCount
 * @property {string|null} lastSyncAt
 * @property {string|null} lastError
 * @property {any} socket
 * @property {boolean} manualDisconnect
 * @property {ReturnType<typeof setTimeout>|null} reconnectTimer
 */

function getOrCreateSession(accountId) {
  let state = sessions.get(accountId);
  if (!state) {
    state = {
      accountId,
      status: 'disconnected',
      qrDataUrl: null,
      phoneNumber: null,
      displayName: null,
      syncHistory: true,
      syncOwnMessages: true,
      syncMedia: true,
      historySyncedCount: 0,
      historyChatsCount: 0,
      lastSyncAt: null,
      lastError: null,
      socket: null,
      manualDisconnect: false,
      reconnectTimer: null,
    };
    sessions.set(accountId, state);
  }
  return state;
}

function serializeSession(state) {
  return {
    accountId: state.accountId,
    status: state.status,
    qrDataUrl: state.qrDataUrl,
    phoneNumber: state.phoneNumber,
    displayName: state.displayName,
    historySyncedCount: state.historySyncedCount,
    historyChatsCount: state.historyChatsCount,
    lastSyncAt: state.lastSyncAt,
    lastError: state.lastError,
  };
}

function sanitizeAccountId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(id)) {
    return null;
  }
  return id;
}

function jidToPhone(jid) {
  if (!jid || typeof jid !== 'string') return '';
  if (
    jid.endsWith('@g.us') ||
    jid.endsWith('@lid') ||
    jid === 'status@broadcast' ||
    jid.endsWith('@newsletter')
  ) {
    return '';
  }
  const userPart = jid.split('@')[0].split(':')[0];
  const digits = userPart.replace(/\D/g, '');
  return digits.length >= 6 && digits.length <= 15 ? digits : '';
}

function phoneToJid(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return `${digits}@s.whatsapp.net`;
}

function toIsoTimestamp(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return new Date().toISOString();
  const ms = n > 1e12 ? n : n * 1000;
  return new Date(ms).toISOString();
}

function unwrapMessage(message) {
  if (!message || typeof message !== 'object') return null;
  if (message.ephemeralMessage?.message) return unwrapMessage(message.ephemeralMessage.message);
  if (message.viewOnceMessage?.message) return unwrapMessage(message.viewOnceMessage.message);
  if (message.viewOnceMessageV2?.message) return unwrapMessage(message.viewOnceMessageV2.message);
  if (message.documentWithCaptionMessage?.message) {
    return unwrapMessage(message.documentWithCaptionMessage.message);
  }
  if (message.deviceSentMessage?.message) {
    return unwrapMessage(message.deviceSentMessage.message);
  }
  if (message.editedMessage?.message) {
    return unwrapMessage(message.editedMessage.message);
  }
  if (message.associatedChildMessage?.message) {
    return unwrapMessage(message.associatedChildMessage.message);
  }
  return message;
}

function extractMessageContent(msg) {
  const inner = unwrapMessage(msg?.message);
  if (!inner) return null;

  if (typeof inner.conversation === 'string' && inner.conversation.trim()) {
    return { type: 'text', text: inner.conversation };
  }
  if (inner.extendedTextMessage?.text) {
    return { type: 'text', text: inner.extendedTextMessage.text };
  }
  if (inner.interactiveMessage?.body?.text) {
    return { type: 'text', text: inner.interactiveMessage.body.text };
  }
  if (inner.buttonsMessage?.contentText) {
    return { type: 'text', text: inner.buttonsMessage.contentText };
  }
  if (inner.listMessage?.description || inner.listMessage?.title) {
    return { type: 'text', text: inner.listMessage.description || inner.listMessage.title };
  }
  if (inner.templateMessage?.hydratedTemplate?.hydratedContentText) {
    return { type: 'text', text: inner.templateMessage.hydratedTemplate.hydratedContentText };
  }
  if (inner.protocolMessage?.editedMessage) {
    return extractMessageContent({ message: inner.protocolMessage.editedMessage });
  }
  if (inner.imageMessage) {
    return {
      type: 'image',
      text: inner.imageMessage.caption || '',
      mimeType: inner.imageMessage.mimetype || 'image/jpeg',
    };
  }
  if (inner.videoMessage) {
    return {
      type: 'video',
      text: inner.videoMessage.caption || '',
      mimeType: inner.videoMessage.mimetype || 'video/mp4',
    };
  }
  if (inner.audioMessage) {
    return {
      type: 'audio',
      text: '',
      mimeType: inner.audioMessage.mimetype || 'audio/ogg',
    };
  }
  if (inner.documentMessage) {
    return {
      type: 'document',
      text: inner.documentMessage.caption || '',
      filename: inner.documentMessage.fileName || 'document',
      mimeType: inner.documentMessage.mimetype || 'application/octet-stream',
    };
  }
  if (inner.stickerMessage) {
    return { type: 'image', text: '[Sticker]', mimeType: 'image/webp' };
  }
  if (inner.locationMessage) {
    const loc = inner.locationMessage;
    return {
      type: 'location',
      text: loc.name || loc.address || `${loc.degreesLatitude}, ${loc.degreesLongitude}`,
    };
  }
  return null;
}

async function postToWacrm(payload) {
  try {
    const res = await fetch(WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-bridge-secret': SHARED_SECRET,
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      console.warn(`[bridge] webhook ${payload.event} failed (${res.status}):`, txt.slice(0, 200));
    }
    return res.ok;
  } catch (err) {
    console.warn(`[bridge] webhook ${payload.event} error:`, err instanceof Error ? err.message : err);
    return false;
  }
}

function mapBaileysStatus(statusCode) {
  // WAMessageStatus: 0 ERROR, 1 PENDING, 2 SERVER_ACK, 3 DELIVERY_ACK, 4 READ, 5 PLAYED
  if (statusCode === 4 || statusCode === 5) return 'read';
  if (statusCode === 3) return 'delivered';
  if (statusCode === 2) return 'sent';
  if (statusCode === 0) return 'failed';
  return null;
}

const MAX_MEDIA_BYTES = 500 * 1024 * 1024;
const LOCAL_MEDIA_ROOT = path.join(__dirname, '..', 'data', 'media');

function extensionForMime(mimeType) {
  const m = String(mimeType || '').toLowerCase();
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  if (m.includes('video/mp4')) return 'mp4';
  if (m.includes('quicktime')) return 'mov';
  if (m.includes('webm')) return 'webm';
  if (m.includes('ogg') || m.includes('opus')) return 'ogg';
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  if (m.includes('audio/mp4') || m.includes('m4a')) return 'm4a';
  if (m.includes('wav')) return 'wav';
  if (m.includes('pdf')) return 'pdf';
  if (m.includes('zip')) return 'zip';
  if (m.includes('wordprocessingml')) return 'docx';
  if (m.includes('spreadsheetml')) return 'xlsx';
  if (m.includes('presentationml')) return 'pptx';
  if (m.includes('msword')) return 'doc';
  if (m.includes('ms-excel')) return 'xls';
  if (m.includes('text/csv')) return 'csv';
  if (m.includes('text/plain')) return 'txt';
  return 'bin';
}

async function saveMediaToLocalDisk(sock, msg, accountId, messageId, mimeType, filename) {
  let tempPath = null;
  let mediaStream = null;
  let writeStream = null;
  try {
    mediaStream = await downloadMediaMessage(
      msg,
      'stream',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage },
    );
    if (!mediaStream) return null;

    const ext = extensionForMime(mimeType);
    const rawName = filename || `${messageId}.${ext}`;
    const cleanName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_');
    const finalName = cleanName.includes('.') ? cleanName : `${cleanName}.${ext}`;
    const safeName = `${Date.now()}-${finalName}`;
    const dir = path.join(LOCAL_MEDIA_ROOT, `account-${accountId}`);
    await fsp.mkdir(dir, { recursive: true });
    const finalPath = path.join(dir, safeName);
    tempPath = `${finalPath}.tmp`;
    writeStream = fs.createWriteStream(tempPath);

    let totalBytes = 0;
    await new Promise((resolve, reject) => {
      const fail = (err) => {
        mediaStream.destroy();
        writeStream.destroy();
        reject(err);
      };
      mediaStream.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_MEDIA_BYTES) {
          fail(new Error('Media exceeds MAX_MEDIA_BYTES'));
          return;
        }
        if (!writeStream.write(chunk)) {
          mediaStream.pause();
          writeStream.once('drain', () => mediaStream.resume());
        }
      });
      mediaStream.once('error', fail);
      writeStream.once('error', fail);
      mediaStream.once('end', () => {
        writeStream.end();
      });
      writeStream.once('finish', resolve);
    });

    if (totalBytes === 0) {
      await fsp.rm(tempPath, { force: true });
      return null;
    }

    await fsp.rename(tempPath, finalPath);
    tempPath = null;
    return `/api/local-media/${accountId}/${safeName}`;
  } catch {
    if (mediaStream && !mediaStream.destroyed) mediaStream.destroy();
    if (writeStream && !writeStream.destroyed) writeStream.destroy();
    if (tempPath) {
      await fsp.rm(tempPath, { force: true }).catch(() => {});
    }
    return null;
  }
}

async function drainHistoryMediaQueue(accountId, sock, queue) {
  if (!queue.length) return;
  let okCount = 0;
  let skipCount = 0;
  const concurrency = 2;
  let index = 0;

  async function worker() {
    while (index < queue.length) {
      const item = queue[index++];
      const mediaUrl = await saveMediaToLocalDisk(
        sock,
        item.msg,
        accountId,
        item.messageId,
        item.mimeType,
        item.filename,
      );
      if (!mediaUrl) {
        skipCount++;
        continue;
      }
      const sent = await postToWacrm({
        event: 'media',
        accountId,
        messageId: item.messageId,
        mediaUrl,
      });
      if (sent) okCount++;
      else skipCount++;
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
  console.log(
    `[bridge] History media synced account=${accountId} ok=${okCount} skipped=${skipCount} total=${queue.length}`,
  );
}

async function connectSession(accountId, opts = {}) {
  const state = getOrCreateSession(accountId);
  if (typeof opts.syncHistory === 'boolean') state.syncHistory = opts.syncHistory;
  if (typeof opts.syncOwnMessages === 'boolean') state.syncOwnMessages = opts.syncOwnMessages;
  if (typeof opts.syncMedia === 'boolean') state.syncMedia = opts.syncMedia;
  state.manualDisconnect = false;
  state.lastError = null;

  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }

  if (state.socket) {
    try {
      state.socket.end(undefined);
    } catch {}
    state.socket = null;
  }

  const authDir = path.join(AUTH_ROOT, accountId);
  await fsp.mkdir(authDir, { recursive: true });
  const { state: authState, saveCreds } = await useMultiFileAuthState(authDir);

  let version;
  try {
    const fetched = await fetchLatestBaileysVersion();
    version = fetched.version;
  } catch {
    version = undefined;
  }

  state.status = 'connecting';
  state.qrDataUrl = null;
  void postToWacrm({
    event: 'connection',
    accountId,
    status: state.status,
    phoneNumber: state.phoneNumber,
    displayName: state.displayName,
  });

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: authState,
    logger,
    printQRInTerminal: false,
    browser: Browsers.windows('Desktop'),
    syncFullHistory: state.syncHistory,
    shouldSyncHistoryMessage: () => state.syncHistory,
    markOnlineOnConnect: false,
  });

  /** @type {Map<string, string>} */
  const lidToPhone = new Map();
  /** @type {Map<string, string>} */
  const contactNames = new Map();
  /** @type {Map<string, string|null>} */
  const avatarCache = new Map();

  function rememberContact(c) {
    if (!c) return null;
    const rawId = c.id || '';
    const rawLid = c.lid || '';
    const rawPhone = c.phoneNumber || '';
    let phone = jidToPhone(rawPhone) || jidToPhone(rawId);
    if (rawId.endsWith('@lid') && phone) lidToPhone.set(rawId, phone);
    if (rawLid && phone) lidToPhone.set(rawLid, phone);
    if (!phone && rawId.endsWith('@lid')) phone = lidToPhone.get(rawId) || '';
    // Prefer phone address-book remark name (`c.name`) over self-set pushName (`c.notify`)
    const name = c.name || c.verifiedName || c.notify || null;
    if (phone && (c.name || !contactNames.has(phone))) {
      if (name) contactNames.set(phone, name);
    }
    return phone ? { phone, name: contactNames.get(phone) || name, jid: phoneToJid(phone) } : null;
  }

  async function fetchAvatarUrl(jid) {
    if (avatarCache.has(jid)) return avatarCache.get(jid);
    try {
      const url = await sock.profilePictureUrl(jid, 'preview');
      avatarCache.set(jid, url || null);
      return url || null;
    } catch {
      avatarCache.set(jid, null);
      return null;
    }
  }

  function stripLidDevice(jid) {
    if (!jid || typeof jid !== 'string' || !jid.endsWith('@lid')) return jid;
    return `${jid.split('@')[0].split(':')[0]}@lid`;
  }

  function resolvePhoneFromKey(key) {
    const remoteJid = stripLidDevice(key?.remoteJid || '');
    const remoteJidAlt = key?.remoteJidAlt || '';
    if (remoteJidAlt) {
      const altPhone = jidToPhone(remoteJidAlt);
      if (altPhone && remoteJid.endsWith('@lid')) {
        lidToPhone.set(remoteJid, altPhone);
      }
      if (altPhone) return altPhone;
    }
    if (remoteJid.endsWith('@lid')) {
      if (lidToPhone.has(remoteJid)) return lidToPhone.get(remoteJid) || '';
      return '';
    }
    return jidToPhone(remoteJid);
  }

  function isSelfPhone(phone) {
    return Boolean(phone && state.phoneNumber && phone === state.phoneNumber);
  }

  async function resolvePhoneFromKeyAsync(key) {
    const syncPhone = resolvePhoneFromKey(key);
    if (syncPhone) return syncPhone;
    const remoteJid = stripLidDevice(key?.remoteJid || '');
    if (remoteJid.endsWith('@lid')) {
      try {
        const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(remoteJid);
        const mapped = jidToPhone(pn || '');
        if (mapped) {
          lidToPhone.set(remoteJid, mapped);
          return mapped;
        }
      } catch {}
    }
    return '';
  }

  async function pushContacts(rawContacts) {
    const list = [];
    const seen = new Set();
    for (const c of rawContacts || []) {
      const info = rememberContact(c);
      if (!info || isSelfPhone(info.phone) || seen.has(info.phone)) continue;
      seen.add(info.phone);
      const avatarUrl = info.jid ? await fetchAvatarUrl(info.jid) : null;
      list.push({ phone: info.phone, name: info.name, avatarUrl });
    }
    if (list.length === 0) return 0;
    let pushed = 0;
    for (let i = 0; i < list.length; i += 100) {
      const ok = await postToWacrm({
        event: 'contacts',
        accountId,
        contacts: list.slice(i, i + 100),
      });
      if (ok) pushed += Math.min(100, list.length - i);
    }
    console.log(`[bridge] Contacts synced account=${accountId} count=${pushed}`);
    return pushed;
  }

  state.socket = sock;
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    if (state.socket !== sock) return;
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      try {
        state.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
        state.status = 'qr_pending';
        void postToWacrm({
          event: 'connection',
          accountId,
          status: 'qr_pending',
          phoneNumber: null,
          displayName: null,
        });
      } catch (err) {
        console.warn('[bridge] QR generation failed:', err);
      }
    }

    if (connection === 'open') {
      const meId = sock.user?.id || '';
      state.status = 'connected';
      state.qrDataUrl = null;
      state.phoneNumber = jidToPhone(meId) || null;
      state.displayName = sock.user?.name || sock.user?.notify || null;
      const selfLid = stripLidDevice(sock.user?.lid || '');
      state.lastError = null;
      console.log(`[bridge] Connected account=${accountId} phone=${state.phoneNumber} lid=${selfLid || 'none'}`);
      void postToWacrm({
        event: 'connection',
        accountId,
        status: 'connected',
        phoneNumber: state.phoneNumber,
        displayName: state.displayName,
      });
    }

    if (connection === 'close') {
      const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      state.qrDataUrl = null;
      state.socket = null;

      if (loggedOut) {
        state.status = 'disconnected';
        state.phoneNumber = null;
        state.displayName = null;
        state.lastError = '已退出登录，请重新扫码连接。';
        await fsp.rm(authDir, { recursive: true, force: true }).catch(() => {});
        void postToWacrm({
          event: 'connection',
          accountId,
          status: 'disconnected',
          phoneNumber: null,
          displayName: null,
        });
      } else if (!state.manualDisconnect) {
        state.status = 'connecting';
        state.lastError = `连接中断 (code=${statusCode ?? 'unknown'})，正在自动重连...`;
        void postToWacrm({
          event: 'connection',
          accountId,
          status: 'connecting',
          phoneNumber: state.phoneNumber,
          displayName: state.displayName,
        });
        state.reconnectTimer = setTimeout(() => {
          void connectSession(accountId);
        }, 3000);
      } else {
        state.status = 'disconnected';
        void postToWacrm({
          event: 'connection',
          accountId,
          status: 'disconnected',
          phoneNumber: state.phoneNumber,
          displayName: state.displayName,
        });
      }
    }
  });

  sock.ev.on('contacts.upsert', async (contacts) => {
    await pushContacts(contacts);
  });

  sock.ev.on('contacts.update', async (updates) => {
    await pushContacts(updates);
  });

  sock.ev.on('lid-mapping.update', (mappings) => {
    if (!mappings || typeof mappings !== 'object') return;
    const entries = Array.isArray(mappings) ? mappings : [mappings];
    for (const m of entries) {
      const lid = m?.lid || m?.lidJid;
      const pn = jidToPhone(m?.pn || m?.pnJid || m?.phoneNumber);
      if (lid && pn) {
        lidToPhone.set(lid, pn);
      }
    }
  });

  // Historical messages delivered once when linking a new device
  sock.ev.on('messaging-history.set', async ({ chats, contacts, messages, isLatest, progress, syncType, lidPnMappings }) => {
    for (const m of lidPnMappings || []) {
      const lid = m?.lid || m?.lidJid;
      const pn = jidToPhone(m?.pn || m?.pnJid || m?.phoneNumber);
      if (lid && pn) lidToPhone.set(lid, pn);
    }
    console.log(
      `[bridge] messaging-history.set account=${accountId} syncType=${syncType ?? '?'} progress=${progress ?? '?'} isLatest=${isLatest ?? '?'} chats=${(chats || []).length} contacts=${(contacts || []).length} messages=${(messages || []).length} lidMaps=${(lidPnMappings || []).length}`,
    );
    if (!state.syncHistory) return;

    await pushContacts(contacts || []);

    const batch = [];
    const mediaQueue = [];
    const seenPhones = new Set();
    let skippedNoPhone = 0;
    let skippedNoContent = 0;
    for (const msg of messages || []) {
      const phone = await resolvePhoneFromKeyAsync(msg?.key);
      if (!phone || isSelfPhone(phone) || !msg?.key?.id) {
        skippedNoPhone++;
        continue;
      }
      if (msg.key.fromMe && !state.syncOwnMessages) continue;
      const content = extractMessageContent(msg);
      if (!content) {
        skippedNoContent++;
        continue;
      }
      seenPhones.add(phone);
      batch.push({
        messageId: msg.key.id,
        phone,
        contactName: contactNames.get(phone) || (!msg.key.fromMe ? msg.pushName : null) || null,
        fromMe: Boolean(msg.key.fromMe),
        type: content.type,
        text: content.text || null,
        filename: content.filename || null,
        status: msg.key.fromMe ? mapBaileysStatus(msg.status) || 'sent' : 'delivered',
        timestamp: toIsoTimestamp(msg.messageTimestamp),
      });
      if (
        state.syncMedia &&
        ['image', 'video', 'audio', 'document'].includes(content.type)
      ) {
        mediaQueue.push({
          messageId: msg.key.id,
          msg,
          mimeType: content.mimeType || null,
          filename: content.filename || null,
        });
      }
    }

    if (batch.length === 0) {
      state.historyChatsCount = Math.max(state.historyChatsCount, (chats || []).length);
      state.lastSyncAt = new Date().toISOString();
      const sampleJids = (messages || []).slice(0, 5).map((m) => ({
        jid: m?.key?.remoteJid,
        alt: m?.key?.remoteJidAlt,
        keys: Object.keys(m?.message || {}),
      }));
      console.log(
        `[bridge] History batch had 0 mappable messages (raw=${(messages || []).length} skippedNoPhone=${skippedNoPhone} skippedNoContent=${skippedNoContent}) samples=${JSON.stringify(sampleJids)}`,
      );
      return;
    }
    const chunkSize = 100;
    let totalSent = 0;
    for (let i = 0; i < batch.length; i += chunkSize) {
      const chunk = batch.slice(i, i + chunkSize);
      const ok = await postToWacrm({
        event: 'history',
        accountId,
        chatsCount: (chats || []).length || seenPhones.size,
        messages: chunk,
      });
      if (ok) totalSent += chunk.length;
    }
    state.historySyncedCount += totalSent;
    state.historyChatsCount = Math.max(state.historyChatsCount, seenPhones.size);
    state.lastSyncAt = new Date().toISOString();
    console.log(`[bridge] History synced account=${accountId} msgs=${totalSent} chats=${seenPhones.size} queuedMedia=${mediaQueue.length}`);
    if (mediaQueue.length > 0) {
      void drainHistoryMediaQueue(accountId, sock, mediaQueue);
    }
  });

  // Real-time inbound & own-outbound messages
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const msg of messages || []) {
      const remoteJid = msg?.key?.remoteJid || '';
      const remoteJidAlt = msg?.key?.remoteJidAlt || '';
      const fromMe = Boolean(msg?.key?.fromMe);
      const phone = await resolvePhoneFromKeyAsync(msg?.key);
      const content = extractMessageContent(msg);
      console.log(
        `[bridge] upsert type=${type} jid=${remoteJid} alt=${remoteJidAlt} fromMe=${fromMe} pushName=${msg?.pushName || ''} phone=${phone || 'UNMAPPED'} contentType=${content?.type || 'NONE'} keys=${Object.keys(msg?.message || {}).join(',')}`,
      );
      if (type !== 'notify' && type !== 'append') continue;
      if (!phone || isSelfPhone(phone) || !msg?.key?.id) continue;
      if (fromMe && !state.syncOwnMessages) continue;
      if (!content) continue;

      let mediaUrl = null;
      const mediaMimeType = content.mimeType || null;
      if (
        state.syncMedia &&
        ['image', 'video', 'audio', 'document'].includes(content.type)
      ) {
        mediaUrl = await saveMediaToLocalDisk(
          sock,
          msg,
          accountId,
          msg.key.id,
          mediaMimeType,
          content.filename || null,
        );
      }

      await postToWacrm({
        event: 'message',
        accountId,
        isAppend: type === 'append',
        message: {
          messageId: msg.key.id,
          phone,
          contactName: !fromMe ? msg.pushName || null : null,
          fromMe,
          type: content.type,
          text: content.text || null,
          filename: content.filename || null,
          status: fromMe ? mapBaileysStatus(msg.status) || 'sent' : 'delivered',
          mediaUrl,
          mediaMimeType,
          timestamp: toIsoTimestamp(msg.messageTimestamp),
        },
      });
    }
  });

  // Delivery / read status updates
  sock.ev.on('messages.update', async (updates) => {
    for (const u of updates || []) {
      const id = u?.key?.id;
      const mapped = mapBaileysStatus(u?.update?.status);
      if (!id || !mapped) continue;
      console.log(`[bridge] status update id=${id} status=${mapped}`);
      await postToWacrm({
        event: 'status',
        accountId,
        messageId: id,
        status: mapped,
      });
    }
  });

  // Explicit receipt updates (read/delivery acks in Baileys v7)
  sock.ev.on('message-receipt.update', async (receipts) => {
    for (const r of receipts || []) {
      const id = r?.key?.id;
      if (!id) continue;
      const rc = r?.receipt || {};
      const status = rc.readTimestamp
        ? 'read'
        : rc.playedTimestamp
          ? 'read'
          : rc.receiptTimestamp
            ? 'delivered'
            : null;
      if (!status) continue;
      console.log(`[bridge] receipt update id=${id} status=${status}`);
      await postToWacrm({
        event: 'status',
        accountId,
        messageId: id,
        status,
      });
    }
  });

  // Inbound / phone-side emoji reactions
  sock.ev.on('messages.reaction', async (reactions) => {
    for (const r of reactions || []) {
      const targetMessageId = r?.key?.id;
      const emoji = r?.reaction?.text || '';
      const phone = resolvePhoneFromKey(r?.key);
      if (!targetMessageId || !phone) continue;
      await postToWacrm({
        event: 'reaction',
        accountId,
        targetMessageId,
        phone,
        emoji,
        fromMe: Boolean(r?.reaction?.key?.fromMe),
      });
    }
  });

  return serializeSession(state);
}

async function disconnectSession(accountId, logout = false) {
  const state = getOrCreateSession(accountId);
  state.manualDisconnect = true;
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  const sock = state.socket;
  state.socket = null;
  if (sock) {
    try {
      if (logout) {
        await sock.logout();
      } else {
        sock.end(undefined);
      }
    } catch {}
  }
  if (logout) {
    const authDir = path.join(AUTH_ROOT, accountId);
    await fsp.rm(authDir, { recursive: true, force: true }).catch(() => {});
    state.phoneNumber = null;
    state.displayName = null;
    state.historySyncedCount = 0;
    state.historyChatsCount = 0;
  }
  state.qrDataUrl = null;
  state.status = 'disconnected';
  void postToWacrm({
    event: 'connection',
    accountId,
    status: 'disconnected',
    phoneNumber: state.phoneNumber,
    displayName: state.displayName,
  });
  return serializeSession(state);
}

async function sendMessage(accountId, payload) {
  const state = sessions.get(accountId);
  if (!state || !state.socket || state.status !== 'connected') {
    const err = new Error('个人号桥接当前未连接，请先扫码连接。');
    err.status = 409;
    throw err;
  }
  const jid = phoneToJid(payload.to);
  if (!jid || jid === '@s.whatsapp.net') {
    const err = new Error('无效的接收手机号。');
    err.status = 400;
    throw err;
  }

  const options = {};
  if (payload.quotedMessageId) {
    options.quoted = {
      key: {
        remoteJid: jid,
        id: payload.quotedMessageId,
        fromMe: Boolean(payload.quotedFromMe),
      },
    };
  }

  let content;
  const type = payload.type || 'text';
  if (type === 'text') {
    content = { text: payload.text || '' };
  } else if (type === 'image' && payload.mediaUrl) {
    content = { image: { url: payload.mediaUrl }, caption: payload.text || undefined };
  } else if (type === 'video' && payload.mediaUrl) {
    content = { video: { url: payload.mediaUrl }, caption: payload.text || undefined };
  } else if (type === 'audio' && payload.mediaUrl) {
    content = { audio: { url: payload.mediaUrl }, ptt: false };
  } else if (type === 'document' && payload.mediaUrl) {
    content = {
      document: { url: payload.mediaUrl },
      fileName: payload.filename || 'document',
      caption: payload.text || undefined,
    };
  } else {
    const err = new Error(`个人号通道暂不支持的消息类型: ${type}`);
    err.status = 400;
    throw err;
  }

  const sent = await state.socket.sendMessage(jid, content, options);
  const messageId = sent?.key?.id || `baileys-${Date.now()}`;
  return { messageId };
}

async function sendReaction(accountId, payload) {
  const state = sessions.get(accountId);
  if (!state || !state.socket || state.status !== 'connected') {
    const err = new Error('个人号桥接当前未连接，请先扫码连接。');
    err.status = 409;
    throw err;
  }
  const jid = phoneToJid(payload.to);
  if (!jid || !payload.targetMessageId) {
    const err = new Error('缺少目标消息 ID 或接收手机号。');
    err.status = 400;
    throw err;
  }
  await state.socket.sendMessage(jid, {
    react: {
      text: payload.emoji || '',
      key: {
        remoteJid: jid,
        id: payload.targetMessageId,
        fromMe: Boolean(payload.fromMe),
      },
    },
  });
  return { ok: true };
}

async function sendPresence(accountId, payload) {
  const state = sessions.get(accountId);
  if (!state || !state.socket || state.status !== 'connected') {
    return { ok: false };
  }
  const jid = phoneToJid(payload.to);
  if (!jid) return { ok: false };
  try {
    if (payload.readMessageId) {
      await state.socket.readMessages([
        { remoteJid: jid, id: payload.readMessageId, fromMe: false },
      ]);
    }
    if (payload.presence) {
      await state.socket.sendPresenceUpdate(payload.presence, jid);
    }
  } catch {
    // Presence and read receipts are best-effort
  }
  return { ok: true };
}

async function syncAvatarsForPhones(accountId, phones) {
  const state = sessions.get(accountId);
  if (!state || !state.socket || state.status !== 'connected') {
    return { synced: 0 };
  }
  const list = [];
  for (const rawPhone of phones || []) {
    const phone = String(rawPhone || '').replace(/\D/g, '');
    if (phone.length < 6 || phone.length > 15) continue;
    try {
      const url = await state.socket.profilePictureUrl(phoneToJid(phone), 'preview');
      if (url) list.push({ phone, avatarUrl: url });
    } catch {
      // No public avatar or privacy restricted
    }
  }
  if (list.length > 0) {
    await postToWacrm({ event: 'contacts', accountId, contacts: list });
  }
  return { synced: list.length };
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    return sendJson(res, 200, {
      status: 'ok',
      sessions: [...sessions.values()].map((s) => ({
        accountId: s.accountId,
        status: s.status,
        phoneNumber: s.phoneNumber,
      })),
    });
  }

  const providedSecret = req.headers['x-bridge-secret'];
  if (providedSecret !== SHARED_SECRET) {
    return sendJson(res, 401, { error: 'Unauthorized bridge request' });
  }

  try {
    if (req.method === 'GET' && url.pathname === '/status') {
      const accountId = sanitizeAccountId(url.searchParams.get('accountId'));
      if (!accountId) return sendJson(res, 400, { error: 'Invalid accountId' });
      const state = getOrCreateSession(accountId);
      return sendJson(res, 200, serializeSession(state));
    }

    if (req.method === 'POST' && url.pathname === '/connect') {
      const body = await readJsonBody(req);
      const accountId = sanitizeAccountId(body.accountId);
      if (!accountId) return sendJson(res, 400, { error: 'Invalid accountId' });
      const info = await connectSession(accountId, body);
      return sendJson(res, 200, info);
    }

    if (req.method === 'POST' && url.pathname === '/disconnect') {
      const body = await readJsonBody(req);
      const accountId = sanitizeAccountId(body.accountId);
      if (!accountId) return sendJson(res, 400, { error: 'Invalid accountId' });
      const info = await disconnectSession(accountId, Boolean(body.logout));
      return sendJson(res, 200, info);
    }

    if (req.method === 'POST' && url.pathname === '/send') {
      const body = await readJsonBody(req);
      const accountId = sanitizeAccountId(body.accountId);
      if (!accountId) return sendJson(res, 400, { error: 'Invalid accountId' });
      const result = await sendMessage(accountId, body);
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/react') {
      const body = await readJsonBody(req);
      const accountId = sanitizeAccountId(body.accountId);
      if (!accountId) return sendJson(res, 400, { error: 'Invalid accountId' });
      const result = await sendReaction(accountId, body);
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/presence') {
      const body = await readJsonBody(req);
      const accountId = sanitizeAccountId(body.accountId);
      if (!accountId) return sendJson(res, 400, { error: 'Invalid accountId' });
      const result = await sendPresence(accountId, body);
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/sync-avatars') {
      const body = await readJsonBody(req);
      const accountId = sanitizeAccountId(body.accountId);
      if (!accountId) return sendJson(res, 400, { error: 'Invalid accountId' });
      const result = await syncAvatarsForPhones(accountId, body.phones);
      return sendJson(res, 200, result);
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    const status = typeof err?.status === 'number' ? err.status : 500;
    const message = err instanceof Error ? err.message : 'Internal bridge error';
    console.error('[bridge] request error:', req.method, url.pathname, message);
    return sendJson(res, status, { error: message });
  }
});

server.listen(PORT, HOST, async () => {
  console.log(`[bridge] wacrm Baileys bridge listening on http://${HOST}:${PORT}`);
  console.log(`[bridge] Forwarding events to ${WEBHOOK_URL}`);

  // Auto-reconnect any existing saved sessions in .auth/
  try {
    const entries = await fsp.readdir(AUTH_ROOT, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const accountId = sanitizeAccountId(entry.name);
      if (!accountId) continue;
      const credsFile = path.join(AUTH_ROOT, entry.name, 'creds.json');
      if (fs.existsSync(credsFile)) {
        console.log(`[bridge] Auto-reconnecting saved session account=${accountId}`);
        void connectSession(accountId);
      }
    }
  } catch {
    // .auth directory may not exist yet
  }
});
