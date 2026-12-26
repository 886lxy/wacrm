import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { decrypt } from '@/lib/whatsapp/encryption'
import { getPhoneNumberHealth } from '@/lib/whatsapp/meta-api'
import {
  parseMessagingLimit,
  parseQualityRating,
  type PhoneHealth,
} from '@/lib/whatsapp/phone-health'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

const CACHE_HEADERS = { 'Cache-Control': 'private, max-age=300' }

function reply(body: PhoneHealth) {
  return NextResponse.json(body, { headers: CACHE_HEADERS })
}

const EMPTY: Omit<PhoneHealth, 'state'> = {
  displayPhoneNumber: null,
  quality: 'UNKNOWN',
  limit: null,
}

export async function GET() {
  try {
    const { supabase, accountId, userId } = await getCurrentAccount()

    const limit = checkRateLimit(`whatsapp-health:${userId}`, RATE_LIMITS.whatsappHealth)
    if (!limit.success) return rateLimitResponse(limit)

    const [{ data: config }, { data: bridge }] = await Promise.all([
      supabaseAdmin()
        .from('whatsapp_config')
        .select('phone_number_id, access_token, status')
        .eq('account_id', accountId)
        .maybeSingle(),
      supabase
        .from('whatsapp_bridge_config')
        .select('active_channel, status, phone_number')
        .eq('account_id', accountId)
        .maybeSingle(),
    ])

    const metaConnected = config?.status === 'connected' && Boolean(config?.phone_number_id)
    const bridgeConnected = bridge?.status === 'connected'

    if (bridgeConnected && (bridge?.active_channel === 'baileys' || !metaConnected)) {
      return reply({
        state: 'connected',
        displayPhoneNumber: bridge.phone_number ? `+${bridge.phone_number}` : null,
        quality: 'GREEN',
        limit: null,
      })
    }

    if (!metaConnected) {
      return reply({ state: 'disconnected', ...EMPTY })
    }

    try {
      const info = await getPhoneNumberHealth({
        phoneNumberId: config.phone_number_id,
        accessToken: decrypt(config.access_token),
      })
      return reply({
        state: 'connected',
        displayPhoneNumber: info.display_phone_number ?? null,
        quality: parseQualityRating(info.quality_rating),
        limit: parseMessagingLimit(info.whatsapp_business_manager_messaging_limit),
      })
    } catch (err) {
      console.error('[whatsapp/health] lookup failed:', err instanceof Error ? err.message : err)
      return reply({ state: 'unavailable', ...EMPTY })
    }
  } catch (err) {
    return toErrorResponse(err)
  }
}
