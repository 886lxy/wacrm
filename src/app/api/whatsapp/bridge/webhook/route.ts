import fsp from 'node:fs/promises';
import path from 'node:path';
import { NextResponse, after } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe';
import { reopenClosedConversation } from '@/lib/conversations/reopen';
import { claimFirstInboundMessage } from '@/lib/conversations/first-inbound';
import { bridgeSharedSecret } from '@/lib/whatsapp/bridge-config';
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply';
import { resumeAwaitingReply, runAutomationsForTrigger } from '@/lib/automations/engine';
import { dispatchInboundToFlows } from '@/lib/flows/engine';
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver';

export const maxDuration = 60;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null;
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    );
  }
  return _adminClient;
}

interface BridgeMessageInput {
  messageId: string;
  phone: string;
  contactName?: string | null;
  fromMe: boolean;
  type: string;
  text?: string | null;
  filename?: string | null;
  status?: string | null;
  mediaUrl?: string | null;
  mediaBase64?: string | null;
  mediaMimeType?: string | null;
  timestamp: string;
}

async function resolveOwnerUserId(accountId: string): Promise<string | null> {
  const db = supabaseAdmin();
  const { data: account } = await db
    .from('accounts')
    .select('owner_user_id')
    .eq('id', accountId)
    .maybeSingle();
  if (account?.owner_user_id) {
    return account.owner_user_id as string;
  }
  const { data: profile } = await db
    .from('profiles')
    .select('user_id')
    .eq('account_id', accountId)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  return (profile?.user_id as string | undefined) ?? null;
}

async function resolveOrCreateContactAndConversation(
  accountId: string,
  ownerUserId: string,
  rawPhone: string,
  contactName?: string | null,
): Promise<{ contactId: string; conversationId: string; isNewContact: boolean }> {
  const db = supabaseAdmin();
  const phone = normalizePhone(rawPhone);

  let contact = await findExistingContact(db, accountId, phone);
  let isNewContact = false;

  if (!contact) {
    const { data: inserted, error } = await db
      .from('contacts')
      .insert({
        account_id: accountId,
        user_id: ownerUserId,
        phone,
        name: contactName || phone,
      })
      .select('id, name, phone')
      .single();

    if (error && isUniqueViolation(error)) {
      contact = await findExistingContact(db, accountId, phone);
    } else if (error) {
      throw new Error(`创建联系人失败: ${error.message}`);
    } else {
      contact = inserted;
      isNewContact = true;
    }
  } else if (contactName && (!contact.name || contact.name === contact.phone)) {
    await db
      .from('contacts')
      .update({ name: contactName })
      .eq('id', contact.id)
      .eq('account_id', accountId);
  }

  if (!contact) {
    throw new Error('无法解析联系人记录');
  }

  const { data: existingConv } = await db
    .from('conversations')
    .select('id, status, unread_count, last_message_at')
    .eq('account_id', accountId)
    .eq('contact_id', contact.id)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (existingConv) {
    return {
      contactId: contact.id,
      conversationId: existingConv.id,
      isNewContact,
    };
  }

  const { data: createdConv, error: convErr } = await db
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: ownerUserId,
      contact_id: contact.id,
      status: 'open',
      unread_count: 0,
    })
    .select('id')
    .single();

  if (convErr && isUniqueViolation(convErr)) {
    const { data: retryConv } = await db
      .from('conversations')
      .select('id')
      .eq('account_id', accountId)
      .eq('contact_id', contact.id)
      .order('created_at', { ascending: true })
      .limit(1)
      .single();
    return { contactId: contact.id, conversationId: retryConv.id, isNewContact };
  }
  if (convErr) throw new Error(`创建会话失败: ${convErr.message}`);

  return { contactId: contact.id, conversationId: createdConv.id, isNewContact };
}

function normalizeContentType(rawType: string): string {
  const allowed = ['text', 'image', 'document', 'audio', 'video', 'location', 'template'];
  return allowed.includes(rawType) ? rawType : 'text';
}

const LOCAL_MEDIA_ROOT = path.join(process.cwd(), 'data', 'media');

function extensionForMime(mimeType?: string | null): string {
  const m = (mimeType || '').toLowerCase();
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

async function uploadBridgeMedia(
  accountId: string,
  messageId: string,
  base64: string,
  mimeType?: string | null,
  filename?: string | null,
): Promise<string | null> {
  try {
    const buf = Buffer.from(base64, 'base64');
    const ext = extensionForMime(mimeType);
    const rawName = filename || `${messageId}.${ext}`;
    const cleanName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_');
    const finalName = cleanName.includes('.') ? cleanName : `${cleanName}.${ext}`;
    const safeName = `${Date.now()}-${finalName}`;
    const dir = path.join(LOCAL_MEDIA_ROOT, `account-${accountId}`);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, safeName), buf);
    return `/api/local-media/${accountId}/${safeName}`;
  } catch (err) {
    console.warn('[bridge/webhook] local media save failed:', err);
    return null;
  }
}

async function ingestMessage(
  accountId: string,
  ownerUserId: string,
  msg: BridgeMessageInput,
  opts: { isHistory: boolean; triggerAutomation: boolean },
) {
  const db = supabaseAdmin();

  // Deduplicate by message_id within account conversations
  const { data: existingMsg } = await db
    .from('messages')
    .select('id')
    .eq('message_id', msg.messageId)
    .limit(1)
    .maybeSingle();
  if (existingMsg) return { inserted: false };

  const { contactId, conversationId, isNewContact } =
    await resolveOrCreateContactAndConversation(
      accountId,
      ownerUserId,
      msg.phone,
      msg.contactName,
    );

  let mediaUrl: string | null = null;
  const expectedPrefix = `/api/local-media/${accountId}/`;
  if (typeof msg.mediaUrl === 'string' && msg.mediaUrl.startsWith(expectedPrefix)) {
    mediaUrl = msg.mediaUrl;
  } else if (msg.mediaBase64 && !opts.isHistory) {
    mediaUrl = await uploadBridgeMedia(
      accountId,
      msg.messageId,
      msg.mediaBase64,
      msg.mediaMimeType,
      msg.filename,
    );
  }

  const contentType = normalizeContentType(msg.type);
  const contentText = msg.text || (msg.filename ? msg.filename : null);

  const initialStatus =
    msg.status && ['sent', 'delivered', 'read', 'failed'].includes(msg.status)
      ? msg.status
      : msg.fromMe
        ? 'sent'
        : 'delivered';

  const { data: insertedMsg, error: insErr } = await db
    .from('messages')
    .insert({
      conversation_id: conversationId,
      sender_type: msg.fromMe ? 'agent' : 'customer',
      content_type: contentType,
      content_text: contentText,
      media_url: mediaUrl,
      message_id: msg.messageId,
      status: initialStatus,
      created_at: msg.timestamp || new Date().toISOString(),
    })
    .select('id, created_at')
    .single();

  if (insErr) {
    if (isUniqueViolation(insErr)) return { inserted: false };
    console.warn('[bridge/webhook] insert message failed:', insErr.message);
    return { inserted: false };
  }

  // Update conversation preview only if this message is newer than current last_message_at
  const { data: conv } = await db
    .from('conversations')
    .select('status, first_inbound_at, last_message_at, unread_count')
    .eq('id', conversationId)
    .single();

  const incomingTime = new Date(msg.timestamp || Date.now()).getTime();
  const currentTime = conv?.last_message_at ? new Date(conv.last_message_at).getTime() : 0;
  const isNewer = incomingTime >= currentTime;

  if (isNewer) {
    const preview = contentText || `[${contentType}]`;
    const patch: Record<string, unknown> = {
      last_message_text: preview,
      last_message_at: msg.timestamp || new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    if (!opts.isHistory && !msg.fromMe) {
      patch.unread_count = (conv?.unread_count ?? 0) + 1;
    }
    await db.from('conversations').update(patch).eq('id', conversationId);
  }

  // History imports NEVER trigger AI / automations / notifications / reopens
  if (opts.isHistory || msg.fromMe) {
    return { inserted: true };
  }

  await reopenClosedConversation(db, { id: conversationId, status: conv?.status });

  if (opts.triggerAutomation && contentText) {
    after(async () => {
      try {
        const isFirstInboundMessage = await claimFirstInboundMessage(
          db,
          { id: conversationId, first_inbound_at: conv?.first_inbound_at },
          msg.timestamp || new Date().toISOString(),
        );
        const consumedByWait = await resumeAwaitingReply({
          accountId,
          contactId,
          context: {
            message_text: contentText,
            conversation_id: conversationId,
          },
        });
        if (isNewContact) {
          await runAutomationsForTrigger({
            accountId,
            triggerType: 'new_contact_created',
            contactId,
            context: {
              conversation_id: conversationId,
              message_text: contentText,
            },
          });
        }
        if (!consumedByWait) {
          await runAutomationsForTrigger({
            accountId,
            triggerType: 'new_message_received',
            contactId,
            context: {
              conversation_id: conversationId,
              message_text: contentText,
            },
          });
          await dispatchInboundToFlows({
            accountId,
            userId: ownerUserId,
            contactId,
            conversationId,
            message: {
              kind: 'text',
              text: contentText,
              meta_message_id: msg.messageId,
            },
            isFirstInboundMessage,
          });
          await dispatchInboundToAiReply({
            accountId,
            contactId,
            conversationId,
            configOwnerUserId: ownerUserId,
            inboundMessageId: msg.messageId,
          });
        }
        await dispatchWebhookEvent(db, accountId, 'message.received', {
          conversation_id: conversationId,
          contact_id: contactId,
          message_id: insertedMsg.id,
          text: contentText,
        });
      } catch (err) {
        console.warn('[bridge/webhook] automation dispatch warning:', err);
      }
    });
  }

  return { inserted: true };
}

export async function POST(request: Request) {
  const expectedSecret = bridgeSharedSecret();
  const providedSecret = request.headers.get('x-bridge-secret') || '';
  if (!expectedSecret || providedSecret !== expectedSecret) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.accountId !== 'string') {
    return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });
  }

  const db = supabaseAdmin();
  const accountId = body.accountId;
  const event = typeof body.event === 'string' ? body.event : '';

  if (event === 'connection') {
    const status = String(body.status || 'disconnected');
    const patch: Record<string, unknown> = {
      account_id: accountId,
      status,
      phone_number: typeof body.phoneNumber === 'string' ? body.phoneNumber : null,
      display_name: typeof body.displayName === 'string' ? body.displayName : null,
      updated_at: new Date().toISOString(),
    };
    if (status === 'connected') {
      patch.connected_at = new Date().toISOString();
      // Auto-activate baileys as the default channel if Official Meta API isn't connected
      const { data: metaCfg } = await db
        .from('whatsapp_config')
        .select('status')
        .eq('account_id', accountId)
        .maybeSingle();
      if (!metaCfg || metaCfg.status !== 'connected') {
        patch.active_channel = 'baileys';
      }
    }
    await db
      .from('whatsapp_bridge_config')
      .upsert(patch, { onConflict: 'account_id' });
    return NextResponse.json({ ok: true });
  }

  if (event === 'status') {
    const messageId = typeof body.messageId === 'string' ? body.messageId : '';
    const status = typeof body.status === 'string' ? body.status : '';
    const rank: Record<string, number> = { sending: 0, sent: 1, delivered: 2, read: 3 };
    if (messageId && (status === 'failed' || status in rank)) {
      const { data: existing } = await db
        .from('messages')
        .select('id, status')
        .eq('message_id', messageId)
        .limit(1)
        .maybeSingle();
      const canTransition =
        existing &&
        (status === 'failed'
          ? existing.status !== 'delivered' &&
            existing.status !== 'read' &&
            existing.status !== 'failed'
          : existing.status === 'failed'
            ? status === 'delivered' || status === 'read'
            : rank[status] > (rank[existing.status] ?? -1));
      if (canTransition) {
        await db
          .from('messages')
          .update({ status })
          .eq('id', existing.id);
      }
    }
    return NextResponse.json({ ok: true });
  }

  if (event === 'reaction') {
    const targetMessageId = typeof body.targetMessageId === 'string' ? body.targetMessageId : '';
    const emoji = typeof body.emoji === 'string' ? body.emoji : '';
    const fromMe = Boolean(body.fromMe);
    if (!targetMessageId) {
      return NextResponse.json({ ok: true });
    }
    const { data: msg } = await db
      .from('messages')
      .select('id, conversation_id')
      .eq('message_id', targetMessageId)
      .limit(1)
      .maybeSingle();
    if (!msg) return NextResponse.json({ ok: true });
    const actorType = fromMe ? 'agent' : 'customer';
    if (!emoji) {
      await db
        .from('message_reactions')
        .delete()
        .eq('message_id', msg.id)
        .eq('actor_type', actorType);
    } else {
      await db
        .from('message_reactions')
        .upsert(
          {
            message_id: msg.id,
            conversation_id: msg.conversation_id,
            actor_type: actorType,
            emoji,
          },
          { onConflict: 'message_id,actor_type' },
        );
    }
    return NextResponse.json({ ok: true });
  }

  const ownerUserId = await resolveOwnerUserId(accountId);
  if (!ownerUserId) {
    return NextResponse.json({ error: 'No account member found' }, { status: 404 });
  }

  const { data: cfg } = await db
    .from('whatsapp_bridge_config')
    .select('trigger_automation, history_synced_count, history_chats_count')
    .eq('account_id', accountId)
    .maybeSingle();

  if (event === 'media') {
    const messageId = typeof body.messageId === 'string' ? body.messageId : '';
    const directMediaUrl = typeof body.mediaUrl === 'string' ? body.mediaUrl : '';
    const mediaBase64 = typeof body.mediaBase64 === 'string' ? body.mediaBase64 : '';
    const expectedPrefix = `/api/local-media/${accountId}/`;
    const hasValidDirectUrl =
      Boolean(directMediaUrl) &&
      directMediaUrl.startsWith(expectedPrefix) &&
      !directMediaUrl.includes('..');

    if (!messageId || (!hasValidDirectUrl && !mediaBase64)) {
      return NextResponse.json({ error: 'Missing media payload' }, { status: 400 });
    }
    const { data: msg } = await db
      .from('messages')
      .select('id, conversation_id, media_url, conversations!inner(account_id)')
      .eq('message_id', messageId)
      .eq('conversations.account_id', accountId)
      .limit(1)
      .maybeSingle();
    if (!msg) return NextResponse.json({ ok: true, updated: false });
    if (msg.media_url) return NextResponse.json({ ok: true, updated: false });

    const mediaUrl = hasValidDirectUrl
      ? directMediaUrl
      : await uploadBridgeMedia(
          accountId,
          messageId,
          mediaBase64,
          typeof body.mediaMimeType === 'string' ? body.mediaMimeType : null,
          typeof body.filename === 'string' ? body.filename : null,
        );
    if (!mediaUrl) {
      return NextResponse.json({ ok: false, error: 'Upload failed' }, { status: 500 });
    }
    await db
      .from('messages')
      .update({ media_url: mediaUrl })
      .eq('id', msg.id);
    return NextResponse.json({ ok: true, updated: true, mediaUrl });
  }

  if (event === 'contacts') {
    const contacts = Array.isArray(body.contacts)
      ? (body.contacts as Array<{ phone?: string; name?: string | null; avatarUrl?: string | null }>)
      : [];
    let syncedCount = 0;
    for (const c of contacts) {
      if (!c?.phone) continue;
      const phone = normalizePhone(c.phone);
      if (!phone || phone.length < 6) continue;
      const existing = await findExistingContact(db, accountId, phone);
      if (!existing) {
        const { error } = await db.from('contacts').insert({
          account_id: accountId,
          user_id: ownerUserId,
          phone,
          name: c.name || phone,
          avatar_url: c.avatarUrl || null,
        });
        if (!error || isUniqueViolation(error)) syncedCount++;
      } else {
        const patch: Record<string, unknown> = {};
        if (c.name && (!existing.name || existing.name === existing.phone)) {
          patch.name = c.name;
        }
        if (c.avatarUrl) {
          patch.avatar_url = c.avatarUrl;
        }
        if (Object.keys(patch).length > 0) {
          await db
            .from('contacts')
            .update(patch)
            .eq('id', existing.id)
            .eq('account_id', accountId);
          syncedCount++;
        }
      }
    }
    return NextResponse.json({ ok: true, synced: syncedCount });
  }

  if (event === 'history') {
    const messages = Array.isArray(body.messages) ? (body.messages as BridgeMessageInput[]) : [];
    let insertedCount = 0;
    for (const msg of messages) {
      if (!msg?.messageId || !msg?.phone) continue;
      const res = await ingestMessage(accountId, ownerUserId, msg, {
        isHistory: true,
        triggerAutomation: false,
      });
      if (res.inserted) insertedCount++;
    }
    const nextCount = (cfg?.history_synced_count ?? 0) + insertedCount;
    const chatsCount = Math.max(
      cfg?.history_chats_count ?? 0,
      typeof body.chatsCount === 'number' ? body.chatsCount : 0,
    );
    await db
      .from('whatsapp_bridge_config')
      .upsert(
        {
          account_id: accountId,
          history_synced_count: nextCount,
          history_chats_count: chatsCount,
          last_sync_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'account_id' },
      );
    return NextResponse.json({ ok: true, inserted: insertedCount });
  }

  if (event === 'message') {
    const msg = body.message as BridgeMessageInput | undefined;
    if (!msg?.messageId || !msg?.phone) {
      return NextResponse.json({ error: 'Missing message data' }, { status: 400 });
    }
    const isAppend = Boolean(body.isAppend);
    const res = await ingestMessage(accountId, ownerUserId, msg, {
      isHistory: isAppend,
      triggerAutomation: Boolean(cfg?.trigger_automation) && !isAppend,
    });
    return NextResponse.json({ ok: true, inserted: res.inserted });
  }

  return NextResponse.json({ error: `Unknown event: ${event}` }, { status: 400 });
}
