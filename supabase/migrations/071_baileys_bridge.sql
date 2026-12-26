-- ============================================================
-- Baileys Personal WhatsApp Bridge Configuration
-- Adds an isolated table per account so the existing Meta
-- `whatsapp_config` table stays completely untouched.
-- ============================================================

CREATE TABLE IF NOT EXISTS whatsapp_bridge_config (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  active_channel TEXT NOT NULL DEFAULT 'meta' CHECK (active_channel IN ('meta', 'baileys')),
  bridge_url TEXT NOT NULL DEFAULT 'http://127.0.0.1:3001',
  status TEXT NOT NULL DEFAULT 'disconnected' CHECK (status IN ('disconnected', 'connecting', 'qr_pending', 'connected')),
  phone_number TEXT,
  display_name TEXT,
  sync_history BOOLEAN NOT NULL DEFAULT true,
  sync_own_messages BOOLEAN NOT NULL DEFAULT true,
  sync_media BOOLEAN NOT NULL DEFAULT true,
  trigger_automation BOOLEAN NOT NULL DEFAULT false,
  history_synced_count INTEGER NOT NULL DEFAULT 0,
  history_chats_count INTEGER NOT NULL DEFAULT 0,
  last_sync_at TIMESTAMPTZ,
  connected_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id)
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_bridge_config_account_id
  ON whatsapp_bridge_config(account_id);

ALTER TABLE whatsapp_bridge_config ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS whatsapp_bridge_config_select ON whatsapp_bridge_config;
CREATE POLICY whatsapp_bridge_config_select ON whatsapp_bridge_config
  FOR SELECT USING (is_account_member(account_id));

DROP POLICY IF EXISTS whatsapp_bridge_config_insert ON whatsapp_bridge_config;
CREATE POLICY whatsapp_bridge_config_insert ON whatsapp_bridge_config
  FOR INSERT WITH CHECK (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS whatsapp_bridge_config_update ON whatsapp_bridge_config;
CREATE POLICY whatsapp_bridge_config_update ON whatsapp_bridge_config
  FOR UPDATE USING (is_account_member(account_id, 'admin'))
  WITH CHECK (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS whatsapp_bridge_config_delete ON whatsapp_bridge_config;
CREATE POLICY whatsapp_bridge_config_delete ON whatsapp_bridge_config
  FOR DELETE USING (is_account_member(account_id, 'admin'));

GRANT SELECT, INSERT, UPDATE, DELETE ON whatsapp_bridge_config TO authenticated;
GRANT ALL ON whatsapp_bridge_config TO service_role;
