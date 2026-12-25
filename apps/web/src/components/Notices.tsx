import { useEffect } from 'react';
import { AlertTriangle, Info, ServerCrash, X } from 'lucide-react';
import { consoleStore, useConsole } from '@/lib/store';
import { cn } from '@/lib/utils';

const LIFETIME_MS = 9_000;

const TONE = {
  info: { icon: Info, box: 'border-violet-500/40 bg-violet-500/10 text-violet-100', mark: 'text-violet-300' },
  warning: { icon: AlertTriangle, box: 'border-amber-500/40 bg-amber-500/10 text-amber-100', mark: 'text-amber-300' },
  error: { icon: ServerCrash, box: 'border-red-500/40 bg-red-500/10 text-red-100', mark: 'text-red-300' },
} as const;

/**
 * Platform notices: the things the dashboard has to say that are not telemetry.
 *
 * These were being collected in the store and never shown, which meant a lost
 * broker or an unreachable researcher register was silent. They sit above the
 * status bar, expire on their own and can be dismissed.
 */
export function Notices() {
  const { notices } = useConsole();
  if (notices.length === 0) return null;

  return (
    <div className="pointer-events-none fixed bottom-10 right-4 z-40 flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2">
      {notices.map((notice) => (
        <NoticeToast key={`${notice.ts}-${notice.message}`} level={notice.level} message={notice.message} ts={notice.ts} />
      ))}
    </div>
  );
}

function NoticeToast({ level, message, ts }: { level: keyof typeof TONE; message: string; ts: number }) {
  const tone = TONE[level] ?? TONE.info;
  const Icon = tone.icon;

  useEffect(() => {
    const timer = setTimeout(() => consoleStore.dismissNotice(ts), LIFETIME_MS);
    return () => clearTimeout(timer);
  }, [ts]);

  return (
    <div
      role="status"
      className={cn('pointer-events-auto flex items-start gap-2 rounded-md border px-3 py-2 backdrop-blur', tone.box)}
    >
      <Icon className={cn('mt-0.5 h-3.5 w-3.5 shrink-0', tone.mark)} />
      <p className="min-w-0 flex-1 font-mono text-[11px] leading-relaxed">{message}</p>
      <button
        type="button"
        onClick={() => consoleStore.dismissNotice(ts)}
        className="shrink-0 rounded-sm text-[11px] opacity-60 transition-opacity hover:opacity-100"
        title="Dismiss"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
