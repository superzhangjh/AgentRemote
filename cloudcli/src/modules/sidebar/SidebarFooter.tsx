import { Settings, AlertTriangle } from 'lucide-react';
import type { TFunction } from 'i18next';
import type { ReactNode } from 'react';

import { IS_PLATFORM } from '@/shared/utils';
import { APP_BUILD_TIME, APP_VERSION } from '@/shared/constants';

const GITHUB_REPO_URL = 'https://github.com/siteboon/claudecodeui';

/** `2026-09-30T08:20:11.000Z` → `09-30 16:20` in the viewer's own time zone. */
const formatBuildStamp = (isoTimestamp: string): string => {
  const built = new Date(isoTimestamp);
  if (Number.isNaN(built.getTime())) {
    return '';
  }

  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(built.getMonth() + 1)}-${pad(built.getDate())} ${pad(built.getHours())}:${pad(built.getMinutes())}`;
};

type SidebarFooterProps = {
  restartRequired: boolean;
  onShowSettings: () => void;
  t: TFunction;
  /** Optional block rendered directly above the Settings divider; SidebarContent passes the search box. */
  beforeSettings?: ReactNode;
  /** Quota block (summary + refresh) sharing the Settings row; SidebarContent passes the quota summary. */
  quotaIndicator?: ReactNode;
};

/** Rendered by SidebarContent at the bottom of the panel for settings, quota and version status. */
export default function SidebarFooter({
  restartRequired,
  onShowSettings,
  t,
  beforeSettings,
  quotaIndicator,
}: SidebarFooterProps) {
  const buildStamp = formatBuildStamp(APP_BUILD_TIME);

  return (
    <div className="flex-shrink-0" style={{ paddingBottom: 'min(env(safe-area-inset-bottom, 0px), 4px)' }}>
      {/* Restart-required banner: the running server version differs from the
          installed/frontend version (updated but not restarted). */}
      {restartRequired && (
        <>
          <div className="nav-divider mx-3" />
          <div className="px-2 py-1.5 md:px-2 md:py-1.5">
            <div className="flex items-center gap-2.5 rounded-lg border border-amber-300/60 bg-amber-50/80 px-2.5 py-2 dark:border-amber-700/40 dark:bg-amber-900/15">
              <AlertTriangle className="h-4 w-4 flex-shrink-0 text-amber-500 dark:text-amber-400" />
              <span className="min-w-0 flex-1 text-xs font-medium text-amber-700 dark:text-amber-300">
                {t('version.restartRequired')}
              </span>
            </div>
          </div>
        </>
      )}

      {/* Optional caller block (the search box) sits directly above Settings. */}
      {beforeSettings}

      {/* Settings */}
      <div className="nav-divider mx-3" />

      {/* Desktop settings and quota split the row down the middle. */}
      <div className="hidden items-center gap-2 px-2 py-1.5 md:flex">
        <button
          className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-1.5 text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
          onClick={onShowSettings}
        >
          <Settings className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate text-sm">{t('actions.settings')}</span>
        </button>
        {quotaIndicator}
      </div>

      {/* Desktop version brand line (OSS mode only) */}
      {!IS_PLATFORM && (
        <div className="hidden px-3 pb-3 pt-2 text-center md:block">
          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[10px] text-muted-foreground/40 transition-colors hover:text-muted-foreground"
          >
            CloudCLI v{APP_VERSION} – {t('branding.openSource')}
          </a>
          {buildStamp && (
            <p className="mt-0.5 text-[10px] text-muted-foreground/40" title={APP_BUILD_TIME}>
              build {buildStamp}
            </p>
          )}
        </div>
      )}

      {/* Mobile settings and quota split the row down the middle. */}
      <div className="px-3 pb-2 pt-2 md:hidden">
        <div className="flex items-stretch gap-2">
          <button
            className="flex h-10 min-w-0 flex-1 items-center gap-3 rounded-xl bg-muted/40 px-3.5 transition-all hover:bg-muted/60 active:scale-[0.98]"
            onClick={onShowSettings}
          >
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-background/80">
              <Settings className="h-4 w-4 text-muted-foreground" />
            </div>
            <span className="truncate text-sm font-normal text-foreground">{t('actions.settings')}</span>
          </button>
          {quotaIndicator}
        </div>
        {buildStamp && (
          <p className="pt-1 text-center text-[10px] text-muted-foreground/40" title={APP_BUILD_TIME}>
            v{APP_VERSION} · build {buildStamp}
          </p>
        )}
      </div>
    </div>
  );
}
