'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  AlertTriangle,
  CheckCircle2,
  History,
  Loader2,
  LogOut,
  Plug,
  QrCode,
  RefreshCw,
  Smartphone,
  Unplug,
  XCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Switch } from '@/components/ui/switch';
import type { BridgeConfigRow, BridgeLiveStatus, WhatsAppChannel } from '@/lib/whatsapp/bridge-config';

interface BridgeResponse {
  configured: boolean;
  bridge_online: boolean;
  bridge_url: string;
  config: BridgeConfigRow | null;
  live: BridgeLiveStatus | null;
}

interface BaileysBridgePanelProps {
  onActiveChannelChange?: (channel: WhatsAppChannel) => void;
  onStatusChange?: (status: string, phoneNumber: string | null) => void;
}

export function BaileysBridgePanel({
  onActiveChannelChange,
  onStatusChange,
}: BaileysBridgePanelProps) {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [bridgeOnline, setBridgeOnline] = useState(false);
  const [bridgeUrl, setBridgeUrl] = useState('http://127.0.0.1:3001');
  const [config, setConfig] = useState<BridgeConfigRow | null>(null);
  const [live, setLive] = useState<BridgeLiveStatus | null>(null);

  const [syncHistory, setSyncHistory] = useState(true);
  const [syncOwnMessages, setSyncOwnMessages] = useState(true);
  const [syncMedia, setSyncMedia] = useState(true);
  const [triggerAutomation, setTriggerAutomation] = useState(false);

  const fetchStatus = useCallback(
    async (hydrateForm = false) => {
      try {
        const res = await fetch('/api/whatsapp/bridge', { cache: 'no-store' });
        if (!res.ok) return;
        const data = (await res.json()) as BridgeResponse;
        setBridgeOnline(Boolean(data.bridge_online));
        setConfig(data.config);
        setLive(data.live);
        const effStatus = data.live?.status || data.config?.status || 'disconnected';
        const effPhone = data.live?.phoneNumber || data.config?.phone_number || null;
        onStatusChange?.(effStatus, effPhone);
        if (data.config?.active_channel) {
          onActiveChannelChange?.(data.config.active_channel);
        }
        if (hydrateForm) {
          setBridgeUrl(data.config?.bridge_url || data.bridge_url || 'http://127.0.0.1:3001');
          setSyncHistory(data.config?.sync_history ?? true);
          setSyncOwnMessages(data.config?.sync_own_messages ?? true);
          setSyncMedia(data.config?.sync_media ?? true);
          setTriggerAutomation(data.config?.trigger_automation ?? false);
        }
      } catch {
        setBridgeOnline(false);
      } finally {
        setLoading(false);
      }
    },
    [onActiveChannelChange, onStatusChange],
  );

  useEffect(() => {
    void fetchStatus(true);
  }, [fetchStatus]);

  const effectiveStatus = live?.status || config?.status || 'disconnected';
  const effectivePhone = live?.phoneNumber || config?.phone_number || null;
  const activeChannel: WhatsAppChannel = config?.active_channel || 'meta';
  const historyMessages = Math.max(
    config?.history_synced_count ?? 0,
    live?.historySyncedCount ?? 0,
  );
  const historyChats = Math.max(
    config?.history_chats_count ?? 0,
    live?.historyChatsCount ?? 0,
  );
  const lastSyncAt = live?.lastSyncAt || config?.last_sync_at || null;

  // Poll rapidly while waiting for QR scan or connecting
  useEffect(() => {
    if (effectiveStatus !== 'qr_pending' && effectiveStatus !== 'connecting') return;
    const timer = setInterval(() => {
      void fetchStatus(false);
    }, 2000);
    return () => clearInterval(timer);
  }, [effectiveStatus, fetchStatus]);

  const callAction = async (
    action: 'connect' | 'disconnect' | 'logout' | 'save_settings' | 'set_active_channel',
    extra?: Record<string, unknown>,
    successMsg?: string,
  ) => {
    setBusy(action);
    try {
      const res = await fetch('/api/whatsapp/bridge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          bridge_url: bridgeUrl,
          sync_history: syncHistory,
          sync_own_messages: syncOwnMessages,
          sync_media: syncMedia,
          trigger_automation: triggerAutomation,
          ...extra,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || '操作失败');
      }
      if (data.config) {
        setConfig(data.config);
        onActiveChannelChange?.(data.config.active_channel);
      }
      if (data.live !== undefined) setLive(data.live);
      if (successMsg) toast.success(successMsg);
      await fetchStatus(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusy(null);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-12 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        正在加载个人号桥接状态...
      </div>
    );
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_380px]">
      <div className="space-y-6">
        {/* Risk warning */}
        <Alert className="border-amber-300 bg-amber-50 dark:border-amber-600/40 dark:bg-amber-950/30">
          <div className="flex items-start gap-3">
            <AlertTriangle className="size-4 text-amber-600 dark:text-amber-400 mt-0.5 shrink-0" />
            <div className="text-sm">
              <AlertTitle className="text-amber-900 dark:text-amber-200 mb-1">个人号协议风险提示</AlertTitle>
              <AlertDescription className="text-amber-800 dark:text-amber-100/80">
                Baileys 基于 WhatsApp Web 多设备协议，属于非官方接入方式，存在一定封号风险。
                建议使用副号或工作号进行一对一沟通和历史同步，请勿用于高频群发广播。
              </AlertDescription>
            </div>
          </div>
        </Alert>

        {/* Connection & Service Status */}
        <Alert className="bg-card border-border">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2">
              {effectiveStatus === 'connected' ? (
                <CheckCircle2 className="size-4 text-emerald-500" />
              ) : effectiveStatus === 'qr_pending' || effectiveStatus === 'connecting' ? (
                <Loader2 className="size-4 animate-spin text-amber-400" />
              ) : (
                <XCircle className="size-4 text-red-500" />
              )}
              <AlertTitle className="text-foreground mb-0">
                {effectiveStatus === 'connected'
                  ? `已连接个人号${effectivePhone ? ` (+${effectivePhone})` : ''}`
                  : effectiveStatus === 'qr_pending'
                    ? '等待手机 WhatsApp 扫码'
                    : effectiveStatus === 'connecting'
                      ? '正在建立连接...'
                      : '个人号未连接'}
              </AlertTitle>
            </div>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                bridgeOnline
                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-300 dark:bg-emerald-500/15 dark:text-emerald-400 dark:border-emerald-500/30'
                  : 'bg-red-50 text-red-700 border border-red-300 dark:bg-red-500/15 dark:text-red-400 dark:border-red-500/30'
              }`}
            >
              <span
                className={`size-1.5 rounded-full ${
                  bridgeOnline ? 'bg-emerald-500 dark:bg-emerald-400' : 'bg-red-500 dark:bg-red-400'
                }`}
              />
              {bridgeOnline ? '桥接服务在线' : '桥接服务未启动'}
            </span>
          </div>
          <AlertDescription className="text-muted-foreground mt-1.5">
            {!bridgeOnline
              ? '未检测到本地桥接服务，请在项目目录运行 npm run bridge 后刷新状态。'
              : live?.lastError
                ? live.lastError
                : effectiveStatus === 'connected'
                  ? '实时双向消息与历史同步通道已就绪。'
                  : '点击下方「连接 / 获取二维码」，用手机 WhatsApp「已关联设备」扫码登录。'}
          </AlertDescription>
        </Alert>

        {/* QR Code Area */}
        {effectiveStatus === 'qr_pending' && live?.qrDataUrl && (
          <Card className="border-primary/40">
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <QrCode className="size-4 text-primary" />
                扫描二维码登录 WhatsApp
              </CardTitle>
              <CardDescription>
                打开手机 WhatsApp → 设置 / 菜单 → 已关联设备 → 关联设备，扫描下方二维码。
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col items-center gap-3 pb-6">
              <div className="rounded-xl bg-white p-3 shadow-sm">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={live.qrDataUrl}
                  alt="WhatsApp 登录二维码"
                  className="size-60 block"
                />
              </div>
              <p className="text-xs text-muted-foreground">
                页面每 2 秒自动检测扫码状态，二维码过期会自动刷新。
              </p>
            </CardContent>
          </Card>
        )}

        {/* Default Sending Channel */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <Smartphone className="size-4 text-primary" />
              发送通道控制
            </CardTitle>
            <CardDescription>
              控制收件箱中点击「发送」时默认走官方 Meta API 还是当前个人号桥接通道。
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between gap-4 rounded-lg border border-border p-3">
              <div>
                <p className="text-sm font-medium text-foreground">
                  将个人号桥接设为当前默认发送通道
                </p>
                <p className="text-xs text-muted-foreground">
                  {activeChannel === 'baileys'
                    ? '当前收件箱发送的文字和媒体消息将通过个人号桥接发出。'
                    : '当前默认使用官方 Meta API；开启后切换为个人号桥接。'}
                </p>
              </div>
              <Switch
                checked={activeChannel === 'baileys'}
                disabled={busy !== null}
                onCheckedChange={(checked) =>
                  void callAction(
                    'set_active_channel',
                    { channel: checked ? 'baileys' : 'meta' },
                    checked ? '已切换为个人号桥接通道' : '已切换回官方 Meta API 通道',
                  )
                }
              />
            </div>

            <div className="flex flex-wrap gap-3">
              <Button
                onClick={() => void callAction('connect', undefined, '正在启动个人号连接...')}
                disabled={busy !== null || !bridgeOnline}
                className="bg-primary hover:bg-primary/90 text-primary-foreground"
              >
                {busy === 'connect' ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Plug className="size-4" />
                )}
                {effectiveStatus === 'connected' ? '重新连接' : '连接 / 获取二维码'}
              </Button>
              <Button
                variant="outline"
                onClick={() => void fetchStatus(false)}
                disabled={busy !== null}
              >
                <RefreshCw className="size-4" />
                刷新状态
              </Button>
              {effectiveStatus !== 'disconnected' && (
                <Button
                  variant="outline"
                  onClick={() => void callAction('disconnect', undefined, '已断开连接（保留登录态）')}
                  disabled={busy !== null}
                >
                  <Unplug className="size-4" />
                  断开连接
                </Button>
              )}
              <Button
                variant="outline"
                onClick={() =>
                  void callAction('logout', undefined, '已退出登录并清除本地凭证，可重新扫码')
                }
                disabled={busy !== null}
                className="border-red-300 text-red-700 hover:bg-red-50 hover:text-red-800 dark:border-red-900 dark:text-red-400 dark:hover:text-red-300 dark:hover:bg-red-950/40"
              >
                <LogOut className="size-4" />
                退出并清除登录态
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* Sync Options */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base">桥接地址与同步设置</CardTitle>
            <CardDescription>配置本地 Baileys 桥接服务地址及消息同步策略。</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="bridge-url">桥接服务地址</Label>
              <Input
                id="bridge-url"
                value={bridgeUrl}
                onChange={(e) => setBridgeUrl(e.target.value)}
                autoComplete="off"
                placeholder="http://127.0.0.1:3001"
              />
            </div>

            <div className="space-y-3 pt-2">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <p className="text-sm font-medium text-foreground">首次扫码同步历史聊天记录</p>
                  <p className="text-xs text-muted-foreground">
                    历史消息会静默入库（按消息 ID 去重），不会触发 AI 回复、自动化或未读提醒。
                  </p>
                </div>
                <Switch checked={syncHistory} onCheckedChange={setSyncHistory} />
              </div>

              <div className="flex items-center justify-between gap-4">
                <div>
                  <p className="text-sm font-medium text-foreground">同步手机端发出的消息</p>
                  <p className="text-xs text-muted-foreground">
                    在手机 WhatsApp App 上回复的消息也会实时同步到 wacrm 收件箱中。
                  </p>
                </div>
                <Switch checked={syncOwnMessages} onCheckedChange={setSyncOwnMessages} />
              </div>

              <div className="flex items-center justify-between gap-4">
                <div>
                  <p className="text-sm font-medium text-foreground">同步媒体文件（含历史媒体 · 本地存储）</p>
                  <p className="text-xs text-muted-foreground">
                    自动下载实时收发及历史记录中的图片、视频、音频、文档与贴纸，直接写入本地 <code>data/media/</code> 目录并流式读取（不占 Supabase 空间，单文件上限 500MB）。
                  </p>
                </div>
                <Switch checked={syncMedia} onCheckedChange={setSyncMedia} />
              </div>

              <div className="flex items-center justify-between gap-4">
                <div>
                  <p className="text-sm font-medium text-foreground">新消息触发 AI / 自动化规则</p>
                  <p className="text-xs text-muted-foreground">
                    默认关闭以避免误回复个人联系人；仅在确认使用 AI 自动回复时开启。
                  </p>
                </div>
                <Switch checked={triggerAutomation} onCheckedChange={setTriggerAutomation} />
              </div>
            </div>

            <Button
              variant="outline"
              onClick={() => void callAction('save_settings', undefined, '同步设置已保存')}
              disabled={busy !== null}
            >
              {busy === 'save_settings' && <Loader2 className="size-4 animate-spin" />}
              保存同步设置
            </Button>
          </CardContent>
        </Card>

        {/* History Sync Stats */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <History className="size-4 text-primary" />
              历史同步统计
            </CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-3 gap-4">
            <div className="rounded-lg border border-border p-3">
              <p className="text-xs text-muted-foreground">已同步会话</p>
              <p className="mt-1 text-xl font-semibold text-foreground">{historyChats}</p>
            </div>
            <div className="rounded-lg border border-border p-3">
              <p className="text-xs text-muted-foreground">已导入消息</p>
              <p className="mt-1 text-xl font-semibold text-foreground">{historyMessages}</p>
            </div>
            <div className="rounded-lg border border-border p-3">
              <p className="text-xs text-muted-foreground">最近同步</p>
              <p className="mt-1 text-xs font-medium text-foreground">
                {lastSyncAt ? new Date(lastSyncAt).toLocaleString('zh-CN') : '尚未同步'}
              </p>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Setup guide sidebar */}
      <div>
        <Card>
          <CardHeader>
            <CardTitle className="text-foreground text-base">桥接配置指南</CardTitle>
            <CardDescription className="text-muted-foreground">
              无需 Docker / Redis，三步即可接入个人 WhatsApp 号。
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4 text-sm text-muted-foreground">
            <div className="flex gap-3">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">
                1
              </span>
              <div>
                <p className="font-medium text-foreground">启动本地桥接服务</p>
                <p className="mt-1 text-xs leading-relaxed">
                  在项目根目录运行 <code className="rounded bg-muted px-1 py-0.5">npm run bridge</code>
                  ，服务默认监听 <code className="rounded bg-muted px-1 py-0.5">127.0.0.1:3001</code>。
                </p>
              </div>
            </div>

            <div className="flex gap-3">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">
                2
              </span>
              <div>
                <p className="font-medium text-foreground">扫码登录个人号</p>
                <p className="mt-1 text-xs leading-relaxed">
                  点击左侧「连接 / 获取二维码」，用手机 WhatsApp「已关联设备」扫码。首次登录会自动拉取最近历史聊天记录。
                </p>
              </div>
            </div>

            <div className="flex gap-3">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">
                3
              </span>
              <div>
                <p className="font-medium text-foreground">切换默认发送通道</p>
                <p className="mt-1 text-xs leading-relaxed">
                  打开「将个人号桥接设为当前默认发送通道」，即可在收件箱里直接向客户收发消息；模板与交互按钮仍仅限官方 API 使用。
                </p>
              </div>
            </div>

            <div className="rounded-lg border border-border bg-muted/40 p-3 text-xs leading-relaxed">
              <p className="font-medium text-foreground mb-1">历史记录同步说明</p>
              能拉取的历史跨度和条数由 WhatsApp 服务端控制，通常为近期聊天记录。登录态保存在本地{' '}
              <code>bridge/.auth/</code>，重启服务后自动重连无需重复扫码。
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
