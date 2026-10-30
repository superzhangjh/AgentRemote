import { useTranslation } from 'react-i18next';
import { memo, useCallback, useMemo } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';

import type { ChatMessage,
  Project,
  ProjectSession,
  LLMProvider,
  ProviderModelActions,
  ProviderModelsDefinition,
  RunFailure } from '@/shared/types';
import { getIntrinsicMessageKey } from '@/modules/chat/utils/messageKeys';
import { groupConsecutiveTools, isToolGroupItem } from '@/modules/chat/utils/toolGrouping';
import { useLazyRowObserver } from '@/modules/chat/hooks/useLazyRowObserver';
import LazyMessageRow from '@/modules/chat/transcript/LazyMessageRow';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import ProviderSelectionEmptyState from '@/modules/chat/transcript/ProviderSelectionEmptyState';
import ToolGroupContainer from '@/modules/chat/transcript/ToolGroupContainer';
import { HistoryLoadStatus } from '@/modules/chat/transcript/HistoryLoadStatus';
import ChatExportMenu from '@/modules/chat/transcript/ChatExportMenu';
import { useDeviceSettings } from '@/shared/hooks/useDeviceSettings';

/**
 * How many of the newest rows mount with real content on the first commit,
 * before the lazy-row observer has had a chance to report what is actually
 * near the viewport. Covers a bit more than one screen of typical rows.
 */
const INITIAL_MOUNTED_TAIL_ROWS = 30;

type ChatMessagesPaneProps = {
  scrollContainerRef: RefObject<HTMLDivElement>;
  onWheel: () => void;
  onTouchMove: () => void;
  isLoadingSessionMessages: boolean;
  isLoadingHistory?: boolean;
  historyLoadError?: string | null;
  hasMoreMessages?: boolean;
  retryHistoryLoad?: () => void;
  loadMoreHistory?: () => void;
  /** True while the viewed session has an active provider run in flight. */
  isProcessing?: boolean;
  /** True while ChatComposer's floating activity/stop tab is rendered above the input. */
  hasActivityIndicator?: boolean;
  chatMessages: ChatMessage[];
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  provider: LLMProvider;
  setProvider: (provider: LLMProvider) => void;
  textareaRef: RefObject<HTMLTextAreaElement>;
  providerModels: Record<LLMProvider, string>;
  setProviderModel: (provider: LLMProvider, model: string) => void;
  providerModelCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  providerModelActions: ProviderModelActions;
  providerModelsLoading: boolean;
  tasksEnabled: boolean;
  isTaskMasterInstalled: boolean | null;
  onShowAllTasks?: (() => void) | null;
  setInput: Dispatch<SetStateAction<string>>;
  visibleMessages: ChatMessage[];
  createDiff: any;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  onGrantToolPermission: (suggestion: { entry: string; toolName: string }) => { success: boolean };
  showRawParameters?: boolean;
  showThinking?: boolean;
  selectedProject: Project;
  /** Loads an already-sent message back into the composer; absent when the provider cannot re-run from a point. */
  onEditMessage?: (message: ChatMessage) => void;
  /** Branches the conversation into a new session ending at a message. */
  onForkFromMessage?: (message: ChatMessage) => void;
  /** Re-sends the last user turn after its run failed or was interrupted. */
  onResendMessage?: (message: ChatMessage, reason: RunFailure) => void;
  /**
   * How the viewed session's most recent run ended when it did not succeed;
   * marks the last user turn as resendable. Undefined while a run is healthy.
   */
  runFailure?: RunFailure;
  /** Fetches the whole transcript for an export, which otherwise only sees the loaded page. */
  onLoadFullTranscript?: () => Promise<ChatMessage[]>;
  /**
   * The async question whose floating card is shown above the composer; its
   * inline transcript row steps aside so the question is not painted twice.
   */
  suppressedAsyncQuestionId?: string;
};

/**
 * Rendered by chat's ChatInterface as the scrolling transcript: the message
 * list and tool groups, the export menu, the provider empty state and the
 * transcript history.
 */
function ChatMessagesPane({
  scrollContainerRef,
  onWheel,
  onTouchMove,
  isLoadingSessionMessages,
  isLoadingHistory = false,
  historyLoadError,
  hasMoreMessages = false,
  retryHistoryLoad,
  loadMoreHistory,
  isProcessing = false,
  hasActivityIndicator = false,
  chatMessages,
  selectedSession,
  currentSessionId,
  provider,
  setProvider,
  textareaRef,
  providerModels,
  setProviderModel,
  providerModelCatalog,
  providerModelActions,
  providerModelsLoading,
  tasksEnabled,
  isTaskMasterInstalled,
  onShowAllTasks,
  setInput,
  visibleMessages,
  createDiff,
  onEditMessage,
  onForkFromMessage,
  onResendMessage,
  runFailure,
  onLoadFullTranscript,
  suppressedAsyncQuestionId,
  onFileOpen,
  onShowSettings,
  onGrantToolPermission,
  showRawParameters,
  showThinking,
  selectedProject,
}: ChatMessagesPaneProps) {
  const { t } = useTranslation('chat');
  const { isMobile } = useDeviceSettings({ trackPWA: false });
  const lazyRows = useLazyRowObserver(scrollContainerRef);
  const groupedVisibleMessages = useMemo(
    () => groupConsecutiveTools(visibleMessages, Boolean(showThinking), isMobile),
    [isMobile, visibleMessages, showThinking],
  );

  // Stable, deterministic keys for the messages rendered this pass.
  //
  // A server refresh can replace source records with equivalent new objects, so
  // object identity is not a durable React key across pagination or hydration.
  // Deriving keys from this render's ordered messages (intrinsic key,
  // disambiguated by occurrence index on collision) preserves existing DOM
  // nodes and component state when older history is prepended.
  const messageKeyMap = useMemo(() => {
    const keys = new WeakMap<ChatMessage, string>();
    const occurrences = new Map<string, number>();
    const assign = (message: ChatMessage) => {
      const intrinsicKey = getIntrinsicMessageKey(message) ?? 'message-generated';
      const seen = occurrences.get(intrinsicKey) ?? 0;
      occurrences.set(intrinsicKey, seen + 1);
      keys.set(message, seen === 0 ? intrinsicKey : `${intrinsicKey}__${seen}`);
    };
    for (const item of groupedVisibleMessages) {
      if (isToolGroupItem(item)) {
        item.messages.forEach(assign);
      } else {
        assign(item);
      }
    }
    return keys;
  }, [groupedVisibleMessages]);

  const getMessageKey = useCallback(
    (message: ChatMessage) =>
      messageKeyMap.get(message) ?? getIntrinsicMessageKey(message) ?? 'message-generated',
    [messageKeyMap],
  );

  // The turn whose run failed is the newest user message: a refused send is the
  // last thing typed, and an interrupted run always sits after the prompt that
  // started it. Only that row carries the resend control.
  const resendableUserMessage = useMemo(() => {
    if (!runFailure) return null;
    for (let index = chatMessages.length - 1; index >= 0; index -= 1) {
      if (chatMessages[index].type === 'user') {
        return chatMessages[index];
      }
    }
    return null;
  }, [chatMessages, runFailure]);

  const hasHistoryStatus = isLoadingHistory || isLoadingSessionMessages || Boolean(historyLoadError) || hasMoreMessages;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollContainerRef}
        onWheel={onWheel}
        onTouchMove={onTouchMove}
        className={`chat-messages-pane relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden pt-3 sm:pt-4 ${
          hasActivityIndicator && !hasHistoryStatus ? 'pb-12 sm:pb-14' : 'pb-3 sm:pb-4'
        }`}
      >
        {chatMessages.length > 0 && (
          <div className="pointer-events-none sticky right-4 top-3 z-10 mb-2 flex justify-end sm:px-4">
            <div className="pointer-events-auto">
              <ChatExportMenu
                messages={chatMessages}
                sessionTitle={selectedSession?.summary || selectedSession?.title}
                provider={provider}
                selectedProject={selectedProject}
                createDiff={createDiff}
                onLoadFullTranscript={onLoadFullTranscript}
              />
            </div>
          </div>
        )}
        <div className="mx-auto w-full max-w-[54.25rem] space-y-3 px-4 sm:space-y-4">
        {(isLoadingSessionMessages || isProcessing) && chatMessages.length === 0 ? (
          <div className="mt-8 text-center text-gray-500 dark:text-gray-400">
            <div className="flex items-center justify-center space-x-2">
              <div className="h-4 w-4 animate-spin rounded-full border-b-2 border-gray-400" />
              <p>{t('session.loading.sessionMessages')}</p>
            </div>
          </div>
        ) : chatMessages.length === 0 ? (
          <ProviderSelectionEmptyState
            selectedSession={selectedSession}
            currentSessionId={currentSessionId}
            provider={provider}
            setProvider={setProvider}
            textareaRef={textareaRef}
            providerModels={providerModels}
            setProviderModel={setProviderModel}
            providerModelCatalog={providerModelCatalog}
            providerModelActions={providerModelActions}
            providerModelsLoading={providerModelsLoading}
            tasksEnabled={tasksEnabled}
            isTaskMasterInstalled={isTaskMasterInstalled}
            onShowAllTasks={onShowAllTasks}
            setInput={setInput}
          />
        ) : (
          <>
            {(() => {
              let prevMessage: ChatMessage | null = null;
              const rowCount = groupedVisibleMessages.length;

              return groupedVisibleMessages.map((item, index) => {
                // Rows near the tail mount their content on first commit so the
                // initial scroll-to-bottom measures real heights; older rows
                // start as placeholders and mount when scrolled toward.
                const initiallyNearViewport = index >= rowCount - INITIAL_MOUNTED_TAIL_ROWS;

                if (isToolGroupItem(item)) {
                  const groupPrevMessage = prevMessage;
                  prevMessage = item.messages[item.messages.length - 1] || prevMessage;

                  return (
                    <LazyMessageRow
                      key={`tool-group-${getMessageKey(item.messages[0])}`}
                      lazyRows={lazyRows}
                      timestamp={item.timestamp}
                      initiallyNearViewport={initiallyNearViewport}
                    >
                      <ToolGroupContainer
                        group={item}
                        prevMessage={groupPrevMessage}
                        createDiff={createDiff}
                        getMessageKey={getMessageKey}
                        onFileOpen={onFileOpen}
                        onShowSettings={onShowSettings}
                        onGrantToolPermission={onGrantToolPermission}
                        showRawParameters={showRawParameters}
                        showThinking={showThinking}
                        selectedProject={selectedProject}
                        provider={provider}
                      />
                    </LazyMessageRow>
                  );
                }

                const messagePrevMessage = prevMessage;
                prevMessage = item;

                return (
                  <LazyMessageRow
                    key={getMessageKey(item)}
                    lazyRows={lazyRows}
                    timestamp={item.timestamp}
                    initiallyNearViewport={initiallyNearViewport}
                  >
                    <MessageComponent
                      message={item}
                      prevMessage={messagePrevMessage}
                      createDiff={createDiff}
                      onFileOpen={onFileOpen}
                      onShowSettings={onShowSettings}
                      onGrantToolPermission={onGrantToolPermission}
                      showRawParameters={showRawParameters}
                      showThinking={showThinking}
                      selectedProject={selectedProject}
                      provider={provider}
                      onEditMessage={onEditMessage}
                      onForkFromMessage={onForkFromMessage}
                      onResendMessage={onResendMessage}
                      resendFailure={item === resendableUserMessage ? runFailure : undefined}
                      compactToolDetails={isMobile}
                      suppressedAsyncQuestionId={suppressedAsyncQuestionId}
                    />
                  </LazyMessageRow>
                );
              });
            })()}
          </>
        )}
        </div>
      </div>
      <div className={hasActivityIndicator && hasHistoryStatus ? 'shrink-0 pb-12 sm:pb-14' : 'shrink-0'}>
        <HistoryLoadStatus
          loading={isLoadingHistory || isLoadingSessionMessages}
          error={historyLoadError}
          hasMore={hasMoreMessages}
          onRetry={() => retryHistoryLoad?.()}
          onLoadMore={() => loadMoreHistory?.()}
        />
      </div>
    </div>
  );
}

export default memo(ChatMessagesPane);
