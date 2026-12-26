import { NextResponse } from 'next/server';
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { getSessionUser, resolveProfileAccountId } from '@/lib/auth/session-user';
import {
  callBridge,
  checkBridgeHealth,
  defaultBridgeUrl,
  normalizeBridgeUrl,
  type BridgeConfigRow,
  type BridgeLiveStatus,
} from '@/lib/whatsapp/bridge-config';

async function getOrCreateConfigRow(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  accountId: string,
): Promise<BridgeConfigRow | null> {
  const { data } = await supabase
    .from('whatsapp_bridge_config')
    .select('*')
    .eq('account_id', accountId)
    .maybeSingle();
  return (data as BridgeConfigRow | null) ?? null;
}

export async function GET() {
  try {
    const session = await getSessionUser();
    if (!session.ok) return session.response;
    const { supabase, user } = session;

    const accountId = await resolveProfileAccountId(supabase, user.id);
    if (!accountId) {
      return NextResponse.json({
        configured: false,
        bridge_online: false,
        config: null,
        live: null,
      });
    }

    const row = await getOrCreateConfigRow(supabase, accountId);
    const bridgeUrl = normalizeBridgeUrl(row?.bridge_url || defaultBridgeUrl());
    const bridgeOnline = await checkBridgeHealth(bridgeUrl);

    let live: BridgeLiveStatus | null = null;
    if (bridgeOnline) {
      try {
        live = await callBridge<BridgeLiveStatus>(
          bridgeUrl,
          `/status?accountId=${encodeURIComponent(accountId)}`,
          { method: 'GET', timeoutMs: 5000 },
        );
      } catch {
        live = null;
      }
    }

    return NextResponse.json({
      configured: Boolean(row),
      bridge_online: bridgeOnline,
      bridge_url: bridgeUrl,
      config: row,
      live,
    });
  } catch (err) {
    if (err instanceof UnauthorizedError || err instanceof ForbiddenError) {
      return toErrorResponse(err);
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '加载桥接配置失败' },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const { supabase, accountId } = ctx;
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const action = typeof body.action === 'string' ? body.action : '';

    const existing = await getOrCreateConfigRow(supabase, accountId);
    const bridgeUrl = normalizeBridgeUrl(
      typeof body.bridge_url === 'string' ? body.bridge_url : existing?.bridge_url,
    );

    const ensureRow = async (patch: Record<string, unknown>) => {
      const payload = {
        account_id: accountId,
        bridge_url: bridgeUrl,
        updated_at: new Date().toISOString(),
        ...patch,
      };
      const { data, error } = await supabase
        .from('whatsapp_bridge_config')
        .upsert(payload, { onConflict: 'account_id' })
        .select('*')
        .single();
      if (error) throw new Error(error.message);
      return data as BridgeConfigRow;
    };

    if (action === 'save_settings') {
      const saved = await ensureRow({
        bridge_url: bridgeUrl,
        sync_history:
          typeof body.sync_history === 'boolean'
            ? body.sync_history
            : (existing?.sync_history ?? true),
        sync_own_messages:
          typeof body.sync_own_messages === 'boolean'
            ? body.sync_own_messages
            : (existing?.sync_own_messages ?? true),
        sync_media:
          typeof body.sync_media === 'boolean'
            ? body.sync_media
            : (existing?.sync_media ?? true),
        trigger_automation:
          typeof body.trigger_automation === 'boolean'
            ? body.trigger_automation
            : (existing?.trigger_automation ?? false),
      });
      return NextResponse.json({ ok: true, config: saved });
    }

    if (action === 'set_active_channel') {
      const channel = body.channel === 'baileys' ? 'baileys' : 'meta';
      const saved = await ensureRow({ active_channel: channel });
      return NextResponse.json({ ok: true, config: saved });
    }

    if (action === 'connect') {
      const saved = await ensureRow({
        bridge_url: bridgeUrl,
        status: 'connecting',
        sync_history:
          typeof body.sync_history === 'boolean'
            ? body.sync_history
            : (existing?.sync_history ?? true),
        sync_own_messages:
          typeof body.sync_own_messages === 'boolean'
            ? body.sync_own_messages
            : (existing?.sync_own_messages ?? true),
        sync_media:
          typeof body.sync_media === 'boolean'
            ? body.sync_media
            : (existing?.sync_media ?? true),
        trigger_automation:
          typeof body.trigger_automation === 'boolean'
            ? body.trigger_automation
            : (existing?.trigger_automation ?? false),
      });

      const live = await callBridge<BridgeLiveStatus>(bridgeUrl, '/connect', {
        method: 'POST',
        body: JSON.stringify({
          accountId,
          syncHistory: saved.sync_history,
          syncOwnMessages: saved.sync_own_messages,
          syncMedia: saved.sync_media,
        }),
      });

      return NextResponse.json({ ok: true, config: saved, live });
    }

    if (action === 'disconnect' || action === 'logout') {
      const logout = action === 'logout';
      let live: BridgeLiveStatus | null = null;
      try {
        live = await callBridge<BridgeLiveStatus>(bridgeUrl, '/disconnect', {
          method: 'POST',
          body: JSON.stringify({ accountId, logout }),
        });
      } catch {
        // Still mark disconnected locally if the bridge process is stopped.
      }
      const saved = await ensureRow({
        status: 'disconnected',
        ...(logout
          ? {
              phone_number: null,
              display_name: null,
              history_synced_count: 0,
              history_chats_count: 0,
            }
          : {}),
      });
      return NextResponse.json({ ok: true, config: saved, live });
    }

    return NextResponse.json({ error: '无效的操作类型' }, { status: 400 });
  } catch (err) {
    if (err instanceof UnauthorizedError || err instanceof ForbiddenError) {
      return toErrorResponse(err);
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '操作桥接服务失败' },
      { status: 500 },
    );
  }
}
