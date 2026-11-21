import { Plus, RefreshCw, PanelLeftClose, ListChecks } from 'lucide-react';
import type { TFunction } from 'i18next';

import { CLOUDCLI_WORDMARK_FONT_FAMILY } from '@/shared/constants';
import { IS_PLATFORM, cn } from '@/shared/utils';
import type { SidebarSearchMode } from '@/shared/types';
import GitHubStarBadge from '@/modules/sidebar/GitHubStarBadge';
import SidebarSearchModeTabs from '@/modules/sidebar/SidebarSearchModeTabs';
import ConnectionStatusButton from '@/modules/sidebar/ConnectionStatusButton';

type SidebarHeaderProps = {
  isPWA: boolean;
  isMobile: boolean;
  isLoading: boolean;
  projectsCount: number;
  runningSessionsCount: number;
  archivedSessionsCount: number;
  isArchivedSessionsLoading: boolean;
  searchMode: SidebarSearchMode;
  onSearchModeChange: (mode: SidebarSearchMode) => void;
  onRefresh: () => void;
  isRefreshing: boolean;
  onCreateProject: () => void;
  /** Opens the multi-select dialog for deleting several projects. */
  onBatchDeleteProjects: () => void;
  onCollapseSidebar: () => void;
  t: TFunction;
};

/** Module-level, not a nested render function, so the wordmark is not remounted on every SidebarHeader render. */
function LogoBlock({ t }: { t: TFunction }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <img src="/logo.svg" alt="" className="h-7 w-7 flex-shrink-0 rounded-lg shadow-sm" />
      <h1
        className="truncate text-sm font-bold tracking-tight text-foreground"
        style={{ fontFamily: CLOUDCLI_WORDMARK_FONT_FAMILY }}
      >
        {t('app.title')}
      </h1>
    </div>
  );
}

/**
 * Rendered by SidebarContent at the top of the panel.
 *
 * One responsive layout instead of the previous desktop and touch copies, so
 * the two cannot drift apart. Three tight rows: brand + connection/actions,
 * agent switcher + list-view tabs (one row, as asked), and the search box.
 * Row spacing is deliberately small — this block sits above the project list,
 * which is what the user is looking at.
 */
export default function SidebarHeader({
  isPWA,
  isMobile,
  isLoading,
  projectsCount,
  runningSessionsCount,
  archivedSessionsCount,
  isArchivedSessionsLoading,
  searchMode,
  onSearchModeChange,
  onRefresh,
  isRefreshing,
  onCreateProject,
  onBatchDeleteProjects,
  onCollapseSidebar,
  t,
}: SidebarHeaderProps) {
  const showSearchTools = (projectsCount > 0 || runningSessionsCount > 0 || archivedSessionsCount > 0 || isArchivedSessionsLoading) && !isLoading;

  const brand = (
    <div className="flex min-w-0 items-center gap-2.5">
      <LogoBlock t={t} />
    </div>
  );

  return (
    <div className="flex-shrink-0">
      {/* Brand + connection and actions */}
      <div
        className="flex items-center justify-between gap-2 px-3 pb-1 pt-2"
        style={isPWA && isMobile ? { paddingTop: '16px' } : {}}
      >
        {IS_PLATFORM ? (
          <a
            href="https://cloudcli.ai/dashboard"
            className="flex min-w-0 items-center gap-2.5 transition-opacity hover:opacity-80 active:opacity-70"
            title={t('tooltips.viewEnvironments')}
          >
            {brand}
          </a>
        ) : (
          brand
        )}

        <div className="flex flex-shrink-0 items-center gap-1">
          <ConnectionStatusButton size="sm" />
          <button
            type="button"
            className={cn(
              'flex items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent/80 hover:text-foreground',
              isMobile ? 'h-8 w-8 bg-muted/50' : 'h-7 w-7',
            )}
            onClick={onRefresh}
            disabled={isRefreshing}
            title={t('tooltips.refresh')}
            aria-label={t('tooltips.refresh')}
          >
            <RefreshCw className={cn(isMobile ? 'h-4 w-4' : 'h-3.5 w-3.5', isRefreshing && 'animate-spin')} />
          </button>
          {projectsCount > 0 && (
            <button
              type="button"
              className={cn(
                'flex items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent/80 hover:text-foreground',
                isMobile ? 'h-8 w-8 bg-muted/50' : 'h-7 w-7',
              )}
              onClick={onBatchDeleteProjects}
              title={t('tooltips.batchDeleteProjects', { defaultValue: '批量删除项目' })}
              aria-label={t('tooltips.batchDeleteProjects', { defaultValue: '批量删除项目' })}
            >
              <ListChecks className={isMobile ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
            </button>
          )}
          <button
            type="button"
            className={cn(
              'flex items-center justify-center rounded-lg transition-transform active:scale-95',
              isMobile
                ? 'h-8 w-8 bg-primary/90 text-primary-foreground'
                : 'h-7 w-7 text-muted-foreground hover:bg-accent/80 hover:text-foreground',
            )}
            onClick={onCreateProject}
            title={t('tooltips.createProject')}
            aria-label={t('tooltips.createProject')}
          >
            <Plus className={isMobile ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
          </button>
          {!isMobile && (
            <button
              type="button"
              className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent/80 hover:text-foreground"
              onClick={onCollapseSidebar}
              title={t('tooltips.hideSidebar')}
              aria-label={t('tooltips.hideSidebar')}
            >
              <PanelLeftClose className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      <GitHubStarBadge />

      {/* List view tabs; conversations are grouped by project, not by agent. */}
      <div className="flex items-center gap-1.5 px-3 pt-1">
        {showSearchTools && (
          <SidebarSearchModeTabs
            searchMode={searchMode}
            onSearchModeChange={onSearchModeChange}
            runningSessionsCount={runningSessionsCount}
            t={t}
          />
        )}
      </div>

      {/* Separates the header controls from the scrollable list below. */}
      <div className="mx-3 mb-2 mt-1.5 border-b border-border/60" />
    </div>
  );
}
