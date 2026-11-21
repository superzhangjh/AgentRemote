import { useMemo, useState } from 'react';
import { EyeOff, Loader2, Trash2 } from 'lucide-react';
import type { TFunction } from 'i18next';

import { Button, Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { Project } from '@/shared/types';

type BatchDeleteProjectsDialogProps = {
  projects: Project[];
  /** Sessions with a run in flight; a project containing one cannot be deleted here. */
  activeSessionIds: ReadonlySet<string>;
  onConfirm: (projectIds: string[], hardDelete: boolean) => Promise<void> | void;
  onCancel: () => void;
  t: TFunction;
};

/** Rendered by SidebarModals to delete or archive several projects at once. */
export default function BatchDeleteProjectsDialog({
  projects,
  activeSessionIds,
  onConfirm,
  onCancel,
  t,
}: BatchDeleteProjectsDialogProps) {
  // Checked projects; local because the dialog's selection is discarded on close.
  const [selectedProjectIds, setSelectedProjectIds] = useState<ReadonlySet<string>>(new Set());
  // Keeps both actions disabled while the batch request is in flight.
  const [isSubmitting, setIsSubmitting] = useState(false);

  const selectableProjects = useMemo(
    () => projects.filter((project) => !(project.sessions ?? []).some((session) => activeSessionIds.has(String(session.id)))),
    [activeSessionIds, projects],
  );
  const isAllSelected = selectableProjects.length > 0
    && selectableProjects.every((project) => selectedProjectIds.has(project.projectId));

  const toggleProject = (projectId: string) => {
    setSelectedProjectIds((previous) => {
      const next = new Set(previous);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const toggleAll = () => {
    setSelectedProjectIds(isAllSelected
      ? new Set()
      : new Set(selectableProjects.map((project) => project.projectId)));
  };

  const confirm = (hardDelete: boolean) => {
    if (!selectedProjectIds.size || isSubmitting) return;
    setIsSubmitting(true);
    void onConfirm([...selectedProjectIds], hardDelete);
  };

  return (
    <Dialog open onOpenChange={(open) => {
      if (!open && !isSubmitting) onCancel();
    }}>
      <DialogContent
        aria-describedby="batch-delete-projects-description"
        animationClassName="animate-bottom-sheet-content-show motion-reduce:animate-none"
        className="bottom-0 left-0 top-auto flex max-h-[85vh] max-w-none translate-x-0 translate-y-0 flex-col rounded-b-none rounded-t-2xl border-x-0 border-b-0 px-4 pb-safe-area-inset-bottom pt-3"
      >
        <DialogTitle>{t('batchDeleteProjects.title', { defaultValue: '批量删除项目' })}</DialogTitle>
        <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-muted-foreground/30" aria-hidden="true" />

        <p id="batch-delete-projects-description" className="mb-3 px-1 text-xs text-muted-foreground">
          {t('batchDeleteProjects.description', {
            defaultValue: '归档会保留项目和会话记录；永久删除会移除项目及其在磁盘上的会话历史。',
          })}
        </p>

        {projects.length === 0 ? (
          <p className="pb-4 pl-1 text-sm text-muted-foreground">
            {t('batchDeleteProjects.empty', { defaultValue: '没有可删除的项目。' })}
          </p>
        ) : (
          <>
            <div className="flex items-center justify-between px-1 pb-2">
              <button
                type="button"
                className="text-sm font-medium text-primary transition-colors hover:text-primary/80 disabled:opacity-50"
                onClick={toggleAll}
                disabled={isSubmitting || selectableProjects.length === 0}
              >
                {isAllSelected
                  ? t('batchDeleteProjects.clearSelection', { defaultValue: '取消全选' })
                  : t('batchDeleteProjects.selectAll', { defaultValue: '全选' })}
              </button>
              <span className="text-xs text-muted-foreground">
                {t('batchDeleteProjects.selectedCount', {
                  count: selectedProjectIds.size,
                  defaultValue: '已选 {{count}} 个项目',
                })}
              </span>
            </div>

            <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto pb-3">
              {projects.map((project) => {
                const sessionCount = Number(project.sessionMeta?.total ?? project.sessions?.length ?? 0);
                const isRunning = (project.sessions ?? []).some((session) => activeSessionIds.has(String(session.id)));

                return (
                  <label
                    key={project.projectId}
                    className={cn(
                      'flex min-h-11 items-center gap-3 rounded-xl border border-border bg-muted/35 px-3 py-2',
                      isRunning ? 'cursor-not-allowed opacity-55' : 'cursor-pointer active:bg-muted',
                    )}
                  >
                    <input
                      type="checkbox"
                      className="h-4 w-4 shrink-0 accent-primary"
                      checked={selectedProjectIds.has(project.projectId)}
                      disabled={isRunning || isSubmitting}
                      onChange={() => toggleProject(project.projectId)}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm" title={project.fullPath || project.displayName}>
                        {project.displayName || project.projectId}
                      </span>
                      <span className="block truncate text-[11px] text-muted-foreground">
                        {t('batchDeleteProjects.sessionCount', {
                          count: sessionCount,
                          defaultValue: '{{count}} 个会话',
                        })}
                      </span>
                    </span>
                    {isRunning && (
                      <span className="shrink-0 text-[11px] font-medium text-amber-600 dark:text-amber-400">
                        {t('batchDeleteProjects.running', { defaultValue: '执行中' })}
                      </span>
                    )}
                  </label>
                );
              })}
            </div>
          </>
        )}

        <div className="flex flex-col gap-2 border-t border-border pt-3">
          <Button
            variant="outline"
            className="w-full justify-start"
            disabled={selectedProjectIds.size === 0 || isSubmitting}
            onClick={() => confirm(false)}
          >
            {isSubmitting
              ? <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              : <EyeOff className="mr-2 h-4 w-4" />}
            {t('batchDeleteProjects.archiveSelected', { defaultValue: '归档所选项目' })}
          </Button>
          <Button
            variant="destructive"
            className="w-full justify-start bg-red-600 text-white hover:bg-red-700"
            disabled={selectedProjectIds.size === 0 || isSubmitting}
            onClick={() => confirm(true)}
          >
            <Trash2 className="mr-2 h-4 w-4" />
            {t('batchDeleteProjects.deleteSelected', { defaultValue: '永久删除所选项目' })}
          </Button>
          <Button variant="ghost" className="w-full" disabled={isSubmitting} onClick={onCancel}>
            {t('actions.cancel')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
