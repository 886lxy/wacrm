// ============================================================
// Helpers for the optional local Baileys personal-account bridge.
// Keeps all bridge HTTP calls and shared-secret handling in one place.
// ============================================================

import path from 'node:path';

export type WhatsAppChannel = 'meta' | 'baileys';

export interface BridgeConfigRow {
  id: string;
  account_id: string;
  active_channel: WhatsAppChannel;
  bridge_url: string;
  status: 'disconnected' | 'connecting' | 'qr_pending' | 'connected';
  phone_number: string | null;
  display_name: string | null;
  sync_history: boolean;
  sync_own_messages: boolean;
  sync_media: boolean;
  trigger_automation: boolean;
  history_synced_count: number;
  history_chats_count: number;
  last_sync_at: string | null;
  connected_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface BridgeLiveStatus {
  accountId: string;
  status: 'disconnected' | 'connecting' | 'qr_pending' | 'connected';
  qrDataUrl: string | null;
  phoneNumber: string | null;
  displayName: string | null;
  historySyncedCount: number;
  historyChatsCount: number;
  lastSyncAt: string | null;
  lastError: string | null;
}

export function defaultBridgeUrl(): string {
  return (process.env.BRIDGE_URL || 'http://127.0.0.1:3001').replace(/\/$/, '');
}

export function bridgeSharedSecret(): string {
  return process.env.BRIDGE_SHARED_SECRET || '';
}

export function normalizeBridgeUrl(raw?: string | null): string {
  const trimmed = (raw || '').trim().replace(/\/$/, '');
  return trimmed || defaultBridgeUrl();
}

export async function callBridge<T>(
  baseUrl: string,
  path: string,
  init?: RequestInit & { timeoutMs?: number },
): Promise<T> {
  const secret = bridgeSharedSecret();
  if (!secret) {
    throw new Error('缺少 BRIDGE_SHARED_SECRET 环境变量，请先配置 .env.local');
  }
  const url = `${normalizeBridgeUrl(baseUrl)}${path}`;
  const controller = new AbortController();
  const timeoutMs = init?.timeoutMs ?? 15000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        'x-bridge-secret': secret,
        ...(init?.headers || {}),
      },
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg =
        typeof data?.error === 'string' && data.error
          ? data.error
          : `桥接服务请求失败 (HTTP ${res.status})`;
      throw new Error(msg);
    }
    return data as T;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('桥接服务响应超时，请确认桥接服务已启动。');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function checkBridgeHealth(baseUrl: string): Promise<boolean> {
  const url = `${normalizeBridgeUrl(baseUrl)}/health`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Returns the bridge config row when this account's active sending channel
 * is set to `baileys`, or null when it should use the Official Meta API.
 */
/**
 * Resolves a wacrm media URL into something the local Baileys bridge can read:
 * - `/api/local-media/<accountId>/<file>` -> absolute local disk path
 * - `/api/media/<bucket>/<path>`          -> short-lived Supabase signed URL
 * - `http://` / `https://`                -> passed through unchanged
 */
export async function resolveMediaForBridge(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adminDb: any,
  mediaUrl: string | null | undefined,
): Promise<string | undefined> {
  if (!mediaUrl) return undefined;
  const trimmed = mediaUrl.trim();
  if (!trimmed) return undefined;

  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }

  const localMatch = /^\/api\/local-media\/(?:account-)?([0-9a-f-]{36})\/([^/?#]+)$/i.exec(trimmed);
  if (localMatch) {
    const [, accountId, rawFile] = localMatch;
    const baseName = path.basename(rawFile);
    return path.join(process.cwd(), 'data', 'media', `account-${accountId}`, baseName);
  }

  const storageMatch = /^\/api\/media\/([^/?#]+)\/(.+)$/.exec(trimmed);
  if (storageMatch) {
    const [, bucket, objectPath] = storageMatch;
    const { data, error } = await adminDb.storage
      .from(bucket)
      .createSignedUrl(decodeURIComponent(objectPath), 300);
    if (error || !data?.signedUrl) {
      throw new Error(`无法生成媒体临时下载链接: ${error?.message || 'not found'}`);
    }
    return data.signedUrl as string;
  }

  return trimmed;
}

export async function getActiveBridgeIfEnabled(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  accountId: string,
): Promise<{ bridge_url: string; status: string } | null> {
  const { data } = await db
    .from('whatsapp_bridge_config')
    .select('active_channel, bridge_url, status')
    .eq('account_id', accountId)
    .maybeSingle();
  if (data?.active_channel === 'baileys') {
    return {
      bridge_url: normalizeBridgeUrl(data.bridge_url),
      status: String(data.status || 'disconnected'),
    };
  }
  return null;
}
