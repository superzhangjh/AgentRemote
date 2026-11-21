import { memo, useState } from 'react';
import { Check, Edit2, GitBranch, Loader2, MoreHorizontal, Shuffle, Trash2, TriangleAlert, X } from 'lucide-react';
import type { TFunction } from 'i18next';

import { Dialog, DialogContent, DialogTitle, LLMProviderLogo } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { LLMProvider, Project, ProjectSession, SessionWithProvider } from '@/shared/types';
import { PROVIDER_LABELS, createSessionViewModel, formatCompactAge } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import { useCompactSidebar } from '@/modules/sidebar/hooks/useCompactSidebar';
import { useProviderSessionIdCopy } from '@/modules/sidebar/hooks/useProviderSessionIdCopy';
import SessionOptions from '@/modules/sidebar/SessionOptions';

type SidebarSessionItemProps = {
  project: Project;
  session: SessionWithProvider;
  selectedSession: ProjectSession | null;
  isProcessing: boolean;
  needsAttention: boolean;
  /** Blocked on a tool approval or a question: the blue state. */
  isAwaitingInput: boolean;
  currentTime: Date;
  /** Resolved for this row, so a keystroke elsewhere does not invalidate it. */
  isEditing: boolean;
  renameDraft: string;
  onRenameDraftChange: (draft: string) => void;
  onStartEditingSession: (projectId: string, sessionId: string, initialName: string) => void;
  onCancelEditingSession: () => void;
  onSaveEditingSession: (projectName: string, sessionId: string, summary: string, provider: LLMProvider) => void;
  onProjectSelect: (project: Project) => void;
  onSessionSelect: (session: SessionWithProvider, projectName: string) => void;
  onDeleteSession: (sessionId: string, sessionTitle: string) => void;
  /** Branches this session into an independent one; absent when its provider cannot. */
  onForkSession?: (session: SessionWithProvider) => void;
  /** Opens the picker that continues this session in a different agent. */
  onHandoffSession?: (session: SessionWithProvider) => void;
  t: TFunction;
};

/**
 * Rendered by SidebarProjectSessions for one session row.
 *
 * Flat by design, matching the project rows: the title is the row. A project can
 * hold sessions from more than one agent, so each row keeps its provider logo —
 * a compact icon rather than the old dashboard-style badge — and the message
 * count and age stay in the tooltip. The status indicator and the options sheet
 * stayed, because both are what the row is used for beyond opening the session.
 */
function SidebarSessionItem({
  project,
  session,
  selectedSession,
  isProcessing,
  needsAttention,
  isAwaitingInput,
  currentTime,
  isEditing,
  renameDraft,
  onRenameDraftChange,
  onStartEditingSession,
  onCancelEditingSession,
  onSaveEditingSession,
  onProjectSelect,
  onSessionSelect,
  onDeleteSession,
  onForkSession,
  onHandoffSession,
  t,
}: SidebarSessionItemProps) {
  const isCompact = useCompactSidebar();
  const sessionView = createSessionViewModel(session, currentTime, t);
  const isSelected = selectedSession?.id === session.id;
  const compactSessionAge = formatCompactAge(sessionView.sessionTime, currentTime);
  const [isMobileOptionsOpen, setIsMobileOptionsOpen] = useState(false);
  const showAttentionIndicator = needsAttention && !isSelected;
  const providerLabel = PROVIDER_LABELS[session.__provider];

  // The desktop controls live in SessionOptions, which owns the rename panel and
  // its outside-click dismissal. The mobile rename sits inside the bottom sheet,
  // which owns its own.
  const { copyState, copyLabel, setOptionsOpen, handleCopyAction, isCopyPending, CopyStateIcon } =
    useProviderSessionIdCopy(session.id, providerLabel);

  const selectSession = () => {
    onProjectSelect(project);
    onSessionSelect(session, project.projectId);
  };

  const saveEditedSession = () => {
    onSaveEditingSession(project.projectId, session.id, renameDraft, session.__provider);
  };

  const requestDeleteSession = () => {
    onDeleteSession(session.id, sessionView.sessionName);
  };

  const setMobileOptionsOpen = (open: boolean) => {
    setIsMobileOptionsOpen(open);
    setOptionsOpen(open);
    if (!open && isEditing) {
      onCancelEditingSession();
    }
  };

  const startMobileRename = () => {
    onStartEditingSession(project.projectId, session.id, sessionView.sessionName);
  };

  const saveMobileRename = () => {
    saveEditedSession();
    setMobileOptionsOpen(false);
  };

  // A row whose provider transcript is gone still lists, so the user can see
  // that it finished; the marker says opening it will show nothing.
  const transcriptMissingLabel = t('tooltips.missingTranscriptIndicator', { defaultValue: 'Conversation history is missing' });
  const rowTitle = [
    sessionView.sessionName,
    providerLabel,
    sessionView.messageCount > 0
      ? t('sessions.messageCount', { count: sessionView.messageCount, defaultValue: '{{count}} messages' })
      : '',
    session.transcriptMissing ? transcriptMissingLabel : '',
    compactSessionAge ? t('projects.lastActiveLabel', { age: compactSessionAge, defaultValue: '{{age}} ago' }) : '',
  ].filter(Boolean).join(' · ');

  // Session status lives in the row's leading column, as a dot, one colour per
  // meaning: blue while the run waits on the user, amber while it works, red
  // when the last finished run failed, green once it has finished successfully
  // with something unread. Both live states breathe — an indicator that never
  // moves reads as a static decoration.
  const failedUnread = showAttentionIndicator && session.lastRunOutcome === 'error';
  const statusDot = isAwaitingInput
    ? { className: 'bg-blue-500 animate-pulse motion-reduce:animate-none', title: t('tooltips.awaitingInputIndicator', { defaultValue: 'Waiting for your answer' }) }
    : isProcessing
      ? { className: 'bg-amber-500 animate-pulse motion-reduce:animate-none', title: t('tooltips.processingSessionIndicator', 'Processing session') }
      : failedUnread
        ? { className: 'bg-red-500', title: t('tooltips.failedUnreadIndicator', { defaultValue: 'Run failed since you last looked' }) }
        : showAttentionIndicator
          ? { className: 'bg-emerald-500', title: t('tooltips.completedUnreadIndicator', { defaultValue: 'Finished since you last looked' }) }
          : null;

  return (
    <div className="group relative">
      <a
        href={`/session/${session.id}`}
        className={cn(
          'relative flex items-center gap-2 rounded-md pl-7 pr-0 text-sm transition-colors',
          isCompact ? 'py-2' : 'py-1.5',
          'text-muted-foreground hover:bg-accent/40 hover:text-foreground',
        )}
        title={rowTitle}
        // Left-click keeps in-app navigation; Ctrl/Cmd/middle-click and the
        // native right-click menu use the href to open a new tab/window.
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          selectSession();
        }}
      >
        {/* Leading column: the open session's bar, then its status dot, aligned
            under the owning project's folder icon. */}
        {isSelected && (
          <span
            aria-hidden="true"
            className="absolute left-0 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-orange-500"
          />
        )}
        {statusDot && (
          <span
            role="status"
            aria-label={statusDot.title}
            title={statusDot.title}
            className={cn('absolute left-4 top-1/2 h-2 w-2 -translate-y-1/2 rounded-full', statusDot.className)}
          />
        )}

        <span className="min-w-0 flex-1 truncate">{sessionView.sessionName}</span>

        {/* The project list mixes agents, so every row names its own. */}
        <span
          title={providerLabel}
          aria-hidden="true"
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-muted/50"
        >
          <LLMProviderLogo provider={session.__provider} className="h-3 w-3" />
        </span>

        {session.transcriptMissing && (
          <TriangleAlert
            role="img"
            aria-label={transcriptMissingLabel}
            className="h-3.5 w-3.5 shrink-0 text-amber-500"
          />
        )}

        {isCompact ? (
          <>
            <button
              type="button"
              aria-label={t('sessions.sessionOptions', { defaultValue: 'Session options' })}
              aria-haspopup="dialog"
              aria-expanded={isMobileOptionsOpen}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground active:scale-95"
              onClick={(event) => {
                event.stopPropagation();
                event.preventDefault();
                setMobileOptionsOpen(true);
              }}
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
          </>
        ) : null}
      </a>

      {!isCompact && (
        <SessionOptions
          className={cn(
            'absolute right-0 top-1/2 -translate-y-1/2 transform transition-all duration-200',
            // Hidden until the pointer is on the row; while renaming, the panel
            // must stay put.
            !isEditing && 'opacity-0 group-hover:opacity-100 focus-within:opacity-100',
          )}
          sessionId={session.id}
          sessionName={sessionView.sessionName}
          provider={session.__provider}
          projectId={project.projectId}
          isProcessing={isProcessing}
          isEditing={isEditing}
          renameDraft={renameDraft}
          onRenameDraftChange={onRenameDraftChange}
          onStartEditingSession={onStartEditingSession}
          onCancelEditingSession={onCancelEditingSession}
          onSaveEditingSession={onSaveEditingSession}
          onDeleteSession={onDeleteSession}
          onFork={onForkSession ? () => onForkSession(session) : undefined}
          onHandoff={onHandoffSession ? () => onHandoffSession(session) : undefined}
          t={t}
        />
      )}

      {isCompact && (
        <Dialog open={isMobileOptionsOpen} onOpenChange={setMobileOptionsOpen}>
          <DialogContent
            aria-describedby="mobile-session-options-description"
            animationClassName="animate-bottom-sheet-content-show motion-reduce:animate-none"
            className="bottom-0 left-0 top-auto max-w-none translate-x-0 translate-y-0 rounded-b-none rounded-t-2xl border-x-0 border-b-0 px-4 pb-safe-area-inset-bottom pt-3"
          >
            <DialogTitle>{sessionView.sessionName}</DialogTitle>
            <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-muted-foreground/30" aria-hidden="true" />

            <p id="mobile-session-options-description" className="mb-4 truncate px-1 text-xs text-muted-foreground">
              {providerLabel}
              {sessionView.messageCount > 0 ? ` · ${sessionView.messageCount}` : ''}
            </p>

            {session.transcriptMissing && (
              <p className="mb-4 flex items-center gap-1.5 rounded-md bg-amber-500/10 px-2 py-1.5 text-xs text-amber-600 dark:text-amber-400">
                <TriangleAlert className="h-3.5 w-3.5 shrink-0" />
                {transcriptMissingLabel}
              </p>
            )}

            {isEditing ? (
              <div className="mb-3 space-y-2">
                <label htmlFor={`mobile-session-rename-${session.id}`} className="block px-1 text-xs font-medium text-muted-foreground">
                  {t('sessions.renameSession')}
                </label>
                <input
                  id={`mobile-session-rename-${session.id}`}
                  type="text"
                  value={renameDraft}
                  onChange={(event) => onRenameDraftChange(event.target.value)}
                  onKeyDown={(event) => {
                    event.stopPropagation();
                    if (event.key === 'Enter') {
                      saveMobileRename();
                    }
                  }}
                  className="w-full rounded-xl border-2 border-primary/40 bg-background px-3 py-3 text-foreground shadow-sm focus:border-primary focus:outline-none"
                  autoFocus
                  autoComplete="off"
                  // 16px keeps iOS Safari from zooming the viewport on focus.
                  style={{ fontSize: '16px' }}
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={saveMobileRename}
                    className="flex min-h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-primary px-4 py-3 text-sm font-medium text-primary-foreground transition-transform active:scale-95"
                  >
                    <Check className="h-5 w-5 flex-shrink-0" />
                    {t('tooltips.save', { defaultValue: 'Save' })}
                  </button>
                  <button
                    type="button"
                    onClick={onCancelEditingSession}
                    className="flex min-h-12 flex-1 items-center justify-center gap-2 rounded-xl border border-border bg-muted/35 px-4 py-3 text-sm font-medium text-foreground transition-colors active:bg-muted"
                  >
                    <X className="h-5 w-5 flex-shrink-0" />
                    {t('tooltips.cancel', { defaultValue: 'Cancel' })}
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={startMobileRename}
                  className="flex min-h-12 w-full items-center gap-3 rounded-xl border border-border bg-muted/35 px-4 py-3 text-left text-foreground transition-colors active:bg-muted"
                >
                  <Edit2 className="h-5 w-5 flex-shrink-0" />
                  <span className="text-sm font-medium">{t('sessions.renameSession')}</span>
                </button>

                <button
                  type="button"
                  onClick={handleCopyAction}
                  disabled={isCopyPending}
                  className={cn(
                    'flex min-h-12 w-full items-center gap-3 rounded-xl border px-4 py-3 text-left transition-colors',
                    copyState === 'copied'
                      ? 'border-green-500/30 bg-green-500/10 text-green-700 dark:text-green-300'
                      : copyState === 'error'
                        ? 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300'
                        : 'border-border bg-muted/35 text-foreground active:bg-muted',
                  )}
                >
                  {isCopyPending ? (
                    <Loader2 className="h-5 w-5 flex-shrink-0 animate-spin" />
                  ) : (
                    <CopyStateIcon className="h-5 w-5 flex-shrink-0" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium">{copyLabel}</span>
                    {copyState === 'error' && (
                      <span className="mt-0.5 block text-xs">Tap to try again.</span>
                    )}
                  </span>
                </button>

                {onForkSession && (
                  <button
                    type="button"
                    onClick={() => {
                      setMobileOptionsOpen(false);
                      onForkSession(session);
                    }}
                    className="flex min-h-12 w-full items-center gap-3 rounded-xl border border-border bg-muted/35 px-4 py-3 text-left text-foreground transition-colors active:bg-muted"
                  >
                    <GitBranch className="h-5 w-5 flex-shrink-0" />
                    <span className="text-sm font-medium">
                      {t('sessions.forkSession', { defaultValue: 'Fork session' })}
                    </span>
                  </button>
                )}

                {onHandoffSession && !isProcessing && (
                  <button
                    type="button"
                    onClick={() => {
                      setMobileOptionsOpen(false);
                      onHandoffSession(session);
                    }}
                    className="flex min-h-12 w-full items-center gap-3 rounded-xl border border-border bg-muted/35 px-4 py-3 text-left text-foreground transition-colors active:bg-muted"
                  >
                    <Shuffle className="h-5 w-5 flex-shrink-0" />
                    <span className="text-sm font-medium">
                      {t('sessions.continueWithAgent', { defaultValue: '用其他 agent 继续' })}
                    </span>
                  </button>
                )}

                {!isProcessing && (
                  <button
                    type="button"
                    onClick={() => {
                      setMobileOptionsOpen(false);
                      requestDeleteSession();
                    }}
                    className="flex min-h-12 w-full items-center gap-3 rounded-xl px-4 py-3 text-left text-red-600 transition-colors active:bg-red-500/10 dark:text-red-400"
                  >
                    <Trash2 className="h-5 w-5 flex-shrink-0" />
                    <span className="text-sm font-medium">{t('sessions.deleteSession')}</span>
                  </button>
                )}
              </div>
            )}

            {!isEditing && (
              <button
                type="button"
                onClick={() => setMobileOptionsOpen(false)}
                className="mb-3 mt-2 min-h-11 w-full rounded-xl text-sm font-medium text-muted-foreground transition-colors active:bg-muted"
              >
                {t('buttons.cancel', { defaultValue: 'Cancel' })}
              </button>
            )}
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

/**
 * Memoized: a websocket session delta re-renders the sidebar roughly every
 * 0.5-2s during a run, and a rename keystroke re-renders it per character.
 *
 * SidebarProjectSessions hands every row but the one being renamed a constant
 * draft, and the session objects come from a per-project cache, so the compare
 * succeeds for the rest. See sidebarRowProps.test.tsx.
 */
export default memo(SidebarSessionItem);
