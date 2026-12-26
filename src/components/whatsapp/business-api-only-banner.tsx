'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Building2, ArrowRight } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

export function useIsBaileysChannel(): boolean {
  const [isBaileys, setIsBaileys] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/whatsapp/bridge', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled && d?.config?.active_channel === 'baileys') {
          setIsBaileys(true);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  return isBaileys;
}

export function BusinessApiBadge({ className = '' }: { className?: string }) {
  return (
    <span
      title="此功能需要 WhatsApp Business 官方 API 才能使用"
      className={`inline-flex items-center rounded-full border border-amber-500/50 bg-amber-50 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-amber-800 whitespace-nowrap dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-300 ${className}`}
    >
      Business
    </span>
  );
}

interface BusinessApiOnlyBannerProps {
  feature: string;
  alwaysShow?: boolean;
}

/**
 * Prominent banner marking pages/features that require the official
 * Meta WhatsApp Business Cloud API and cannot run on a personal account
 * (Baileys bridge).
 */
export function BusinessApiOnlyBanner({
  feature,
  alwaysShow = false,
}: BusinessApiOnlyBannerProps) {
  const isBaileys = useIsBaileysChannel();
  if (!alwaysShow && !isBaileys) return null;

  return (
    <Alert className="mb-6 border-amber-300 bg-amber-50 dark:border-amber-500/40 dark:bg-amber-950/30">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <Building2 className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <div>
            <AlertTitle className="mb-1 flex items-center gap-2 text-amber-900 dark:text-amber-200">
              <span>需要 WhatsApp Business 官方版</span>
              <BusinessApiBadge />
            </AlertTitle>
            <AlertDescription className="text-sm text-amber-800 dark:text-amber-100/80">
              个人号桥接（Baileys）暂不支持「{feature}」。如需使用此功能，请切换并连接 Meta WhatsApp Business 官方 API。
            </AlertDescription>
          </div>
        </div>
        <Link href="/settings?tab=whatsapp">
          <Button
            size="sm"
            variant="outline"
            className="border-amber-400 bg-white text-amber-800 hover:bg-amber-100 hover:text-amber-900 dark:border-amber-500/40 dark:bg-transparent dark:text-amber-200 dark:hover:bg-amber-500/15 dark:hover:text-amber-100"
          >
            前往切换通道
            <ArrowRight className="ml-1 size-3.5" />
          </Button>
        </Link>
      </div>
    </Alert>
  );
}
