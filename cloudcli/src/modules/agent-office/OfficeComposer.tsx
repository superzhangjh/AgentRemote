import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AssistantRuntimeProvider, ComposerPrimitive, MessageNotSentError, useExternalStoreRuntime } from '@assistant-ui/react';
import type { AppendMessage, Attachment, AttachmentAdapter, PendingAttachment, ThreadMessageLike } from '@assistant-ui/react';
import type { KeyboardEvent, ReactNode } from 'react';
import { AlertTriangle, ArrowUp, Bot, ClipboardList, FileText, Hand, ImagePlus, LoaderCircle, Mic, Paperclip, Plus, RotateCcw, ShieldQuestion, Smile, Square, X } from 'lucide-react';

import { useVoiceInput } from '@/modules/chat';
import type { AgentKind } from '@/modules/agent-office/modals/AgentIcon';
import { AnimalAvatar } from '@/modules/agent-office/modals/AnimalAvatar';
import { api } from '@/shared/api';
import { hasNativeVoice } from '@/shared/nativeVoice';
import type { ChatAttachment, PermissionMode, TaskRoleTemplate } from '@/shared/types';
import { registerNativeBackHandler } from '@/shared/utils';
import '@/modules/agent-office/office-assistant-composer.css';

/** A selectable agent in the office composer's @ mention list; resolved from the task's lead and workers. */
export type OfficeMentionOption = {
  id: string;
  label: string;
  animalId: string | null;
  agent: AgentKind | null;
  workItemId: string | null;
  running: boolean;
  role?: TaskRoleTemplate;
};

export type ComposerSendMode = 'steer' | 'queue' | 'send';

type OfficeComposerProps = {
  /** The office history and composer share one assistant-ui runtime. */
  threadMessages?: ThreadMessageLike[];
  children?: (composer: ReactNode) => ReactNode;
  value: string;
  onChange: (value: string) => void;
  onSend: (content: string, attachments: ChatAttachment[], options?: { mode?: ComposerSendMode }) => Promise<boolean>;
  disabled?: boolean;
  active?: boolean;
  sendDisabled?: boolean;
  busy?: boolean;
  runningLabel?: string;
  runningTargets?: OfficeMentionOption[];
  onStopTarget?: (workItemId?: string) => void;
  onStop?: () => void;
  placeholder?: string;
  submitLabel?: string;
  options?: ReactNode;
  toolbarOptions?: ReactNode;
  mentions?: OfficeMentionOption[];
  onConfigureRoles?: () => void;
  /** Current permission mode for the task's boss and writable worker turns. */
  permissionMode?: PermissionMode;
  /** Permission modes the active provider supports; the picker is hidden when empty. */
  permissionModes?: PermissionMode[];
  /** Human label of the active provider, used in the picker's accessible text. */
  providerLabel?: string;
  onPermissionModeChange?: (mode: PermissionMode) => void;
  attachmentMode?: 'enabled' | 'disabled';
  /** Whether the task has failed or was interrupted, turning the send action into a retry action. */
  isFailedOrInterrupted?: boolean;
  /** Callback to resume or retry the failed/interrupted task when draft is empty. */
  onRetry?: () => void;
};

// Office permission picker appearance, mirroring the direct-chat composer's modes.
const PERMISSION_APPEARANCE: Record<PermissionMode, { icon: typeof Hand; label: string }> = {
  default: { icon: Hand, label: '默认' },
  auto: { icon: Bot, label: '自动' },
  acceptEdits: { icon: Smile, label: '自动通过编辑' },
  bypassPermissions: { icon: AlertTriangle, label: '全部通过' },
  plan: { icon: ClipboardList, label: '只读计划' },
};

/** Compact office-styled permission picker; used only by the office composer. */
function ComposerPermissionPicker({ permissionMode, permissionModes, providerLabel, onChange, disabled }: { permissionMode: PermissionMode; permissionModes: PermissionMode[]; providerLabel: string; onChange: (mode: PermissionMode) => void; disabled: boolean }) {
  const details = useRef<HTMLDetailsElement>(null);
  if (!permissionModes.length) return null;
  const active = PERMISSION_APPEARANCE[permissionMode] ?? PERMISSION_APPEARANCE.default;
  const ActiveIcon = active.icon;
  return <details ref={details} className="office-permission-menu" data-mode={permissionMode}>
    <summary aria-label={`选择权限模式：当前${active.label}`} title={`${providerLabel} 的权限模式`} aria-disabled={disabled}><ActiveIcon size={16} aria-hidden /><span>{active.label}</span></summary>
    <div className="office-permission-options" role="menu" aria-label={`${providerLabel} 权限模式`}>
      {permissionModes.map((mode) => {
        const appearance = PERMISSION_APPEARANCE[mode] ?? { icon: ShieldQuestion, label: mode };
        const ModeIcon = appearance.icon;
        return <button type="button" role="menuitemradio" aria-checked={mode === permissionMode} disabled={disabled} key={mode} onClick={() => { onChange(mode); if (details.current) details.current.open = false; }}><ModeIcon size={15} aria-hidden /><span>{appearance.label}</span></button>;
      })}
    </div>
  </details>;
}

/** Used by the office project and task screens for durable uploads and explicit dictation. */
export function OfficeComposer({ threadMessages = [], children, value, onChange, onSend, disabled = false, active = true, sendDisabled = false, busy = false, runningLabel, runningTargets, onStopTarget, onStop, placeholder = '输入要求，或添加图片和文件…', submitLabel = '发送', options, toolbarOptions, mentions = [], onConfigureRoles, permissionMode = 'default', permissionModes = [], providerLabel = 'Agent', onPermissionModeChange, attachmentMode = 'enabled', isFailedOrInterrupted = false, onRetry }: OfficeComposerProps) {
  // Reports upload, recording and send failures within the composer, preserving the draft.
  const [error, setError] = useState<string | null>(null);
  // Locks duplicate submission until the caller has accepted or rejected this exact draft.
  const [sending, setSending] = useState(false);
  // The caret-anchored index of the '@' that opened the mention list; null when it is closed.
  const [mentionStart, setMentionStart] = useState<number | null>(null);
  // The unmatched text after '@' that filters mention labels.
  const [mentionQuery, setMentionQuery] = useState('');
  // The highlighted mention row, always clamped to the filtered list when used.
  const [mentionIndex, setMentionIndex] = useState(0);
  const composer = useRef<HTMLFormElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const submitLock = useRef(false);
  const mounted = useRef(true);
  const previews = useRef(new Map<string, string>());
  const uploaded = useRef(new Map<string, ChatAttachment>());
  const retainedAttachments = useRef(new Set<string>());
  const onChangeRef = useRef(onChange);
  const draftRef = useRef(value);
  const activeRef = useRef(active);
  useEffect(() => { onChangeRef.current = onChange; }, [onChange]);
  useEffect(() => { draftRef.current = value; activeRef.current = active; }, [value, active]);

  const voice = useVoiceInput((text) => {
    if (!activeRef.current) return;
    onChange(`${draftRef.current}${draftRef.current.trim() ? '\n' : ''}${text}`);
    textarea.current?.focus();
  }, (message) => setError(`语音输入失败：${message}`));
  const cancelVoice = voice.cancel;

  useEffect(() => {
    if (!active) {
      cancelVoice();
      composer.current?.querySelectorAll<HTMLDetailsElement>('details[open]').forEach((details) => { details.open = false; });
    }
  }, [active, cancelVoice]);

  useEffect(() => {
    const closeMenus = () => {
      const opened = composer.current?.querySelectorAll<HTMLDetailsElement>('details[open]');
      opened?.forEach((details) => { details.open = false; });
      return Boolean(opened?.length);
    };
    const onPointer = (event: PointerEvent) => {
      composer.current?.querySelectorAll<HTMLDetailsElement>('details[open]').forEach((details) => {
        if (event.target instanceof Node && !details.contains(event.target)) details.open = false;
      });
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && closeMenus()) event.preventDefault();
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    const unregisterBack = registerNativeBackHandler(closeMenus, 2);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
      unregisterBack();
    };
  }, []);

  useEffect(() => {
    mounted.current = true;
    const retainedPreviews = previews.current;
    const retainedUploads = uploaded.current;
    const retainedIds = retainedAttachments.current;
    return () => {
      mounted.current = false;
      retainedPreviews.forEach((url) => URL.revokeObjectURL(url));
      retainedPreviews.clear();
      retainedUploads.clear();
      retainedIds.clear();
    };
  }, []);

  // Opening/refresh happens on every change so pasting or moving the caret keeps the list in sync.
  const syncMention = (input: HTMLTextAreaElement) => {
    const caret = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, caret);
    const at = before.lastIndexOf('@');
    if (at === -1 || /\s/.test(before.slice(at + 1))) { setMentionStart(null); return; }
    setMentionStart(at);
    setMentionQuery(before.slice(at + 1));
    setMentionIndex(0);
  };

  // Replaces '@query' with '@label ' and restores the caret after the inserted mention.
  const chooseMention = (option: OfficeMentionOption) => {
    if (mentionStart === null) return;
    const caret = textarea.current?.selectionStart ?? value.length;
    const caretTarget = mentionStart + option.label.length + 2;
    onChange(`${value.slice(0, mentionStart)}@${option.label} ${value.slice(caret)}`);
    setMentionStart(null);
    setMentionQuery('');
    requestAnimationFrame(() => { const input = textarea.current; if (input) { input.focus(); input.setSelectionRange(caretTarget, caretTarget); } });
  };

  // Mention keys are handled first so Enter picks a row instead of submitting the draft.
  const handleMentionKeys = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (mentionStart === null || !filteredMentions.length) return;
    if (event.key === 'ArrowDown') { event.preventDefault(); setMentionIndex((index) => Math.min(index + 1, filteredMentions.length - 1)); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setMentionIndex((index) => Math.max(index - 1, 0)); }
    else if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); chooseMention(filteredMentions[Math.min(mentionIndex, filteredMentions.length - 1)]); }
    else if (event.key === 'Escape') { event.preventDefault(); setMentionStart(null); }
  };

  const releaseAttachment = (id: string) => {
    const preview = previews.current.get(id);
    if (preview) URL.revokeObjectURL(preview);
    previews.current.delete(id);
    uploaded.current.delete(id);
    retainedAttachments.current.delete(id);
  };

  // The library owns attachment state; the adapter keeps server uploads reusable after a rejected send.
  const attachmentAdapter = useMemo<AttachmentAdapter>(() => ({
    accept: '*',
    async *add({ file }) {
      // Upload identities also work in HTTP Android WebViews without randomUUID.
      const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      retainedAttachments.current.add(id);
      if (file.type.startsWith('image/')) previews.current.set(id, URL.createObjectURL(file));
      const attachment: PendingAttachment = { id, type: file.type.startsWith('image/') ? 'image' : 'file', name: file.name, contentType: file.type, file, status: { type: 'running', reason: 'uploading', progress: 0 } };
      yield attachment;
      try {
        const form = new FormData();
        form.append('files', file);
        const response = await api.assets.uploadFiles(form);
        const result = await response.json().catch(() => null);
        if (!response.ok) throw new Error(typeof result?.error === 'string' ? result.error : '上传失败，请重试');
        const stored = result?.attachments?.[0] as ChatAttachment | undefined;
        if (!stored?.path) throw new Error('上传结果不完整，请重试');
        // A removed upload may finish late; its result must never reappear in the draft.
        if (!mounted.current || !retainedAttachments.current.has(id)) return;
        uploaded.current.set(id, stored);
        yield { ...attachment, status: { type: 'requires-action', reason: 'composer-send' } };
      } catch (failure) {
        if (!mounted.current || !retainedAttachments.current.has(id)) return;
        yield { ...attachment, status: { type: 'incomplete', reason: 'error', message: failure instanceof Error ? failure.message : '上传失败，请重试' } };
      }
    },
    async send(attachment) {
      if (!uploaded.current.has(attachment.id)) throw new Error('附件尚未上传完成');
      return { ...attachment, status: { type: 'complete' }, content: [] };
    },
    // assistant-ui also calls remove after dispatch. Keep durable uploads until the office accepts the send.
    async remove() {},
  }), []);

  // Displays the chosen office send mode while its API request is pending.
  const [sendingMode, setSendingMode] = useState<ComposerSendMode | null>(null);
  const hasRunningTargets = Boolean(runningTargets && runningTargets.length > 0);
  const isExecuting = hasRunningTargets || Boolean(runningLabel);
  const mode = useRef<ComposerSendMode | undefined>(undefined);
  const runtime = useExternalStoreRuntime<ThreadMessageLike>({
    messages: threadMessages,
    convertMessage: (entry) => entry,
    isRunning: isExecuting,
    isDisabled: !active || disabled,
    isSendDisabled: !active || disabled || busy || sending || sendDisabled || voice.state !== 'idle',
    adapters: { attachments: attachmentAdapter },
    onCancel: async () => { onStop?.(); },
    onNew: async (entry: AppendMessage) => {
      const chosenMode = mode.current ?? (hasRunningTargets ? 'steer' : 'send');
      mode.current = undefined;
      if (submitLock.current) throw new MessageNotSentError();
      submitLock.current = true;
      setSending(true);
      setSendingMode(chosenMode);
      setError(null);
      try {
        const text = entry.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n').trim();
        const files = (entry.attachments ?? []).map((attachment) => {
          const stored = uploaded.current.get(attachment.id);
          if (!stored) throw new Error('附件尚未上传完成，请重试');
          return stored;
        });
        const accepted = chosenMode === 'send' ? await onSend(text, files) : await onSend(text, files, { mode: chosenMode });
        if (!accepted) throw new MessageNotSentError();
        (entry.attachments ?? []).forEach((attachment) => releaseAttachment(attachment.id));
      } catch (failure) {
        if (mounted.current && !(failure instanceof MessageNotSentError)) setError(failure instanceof Error ? failure.message : '发送失败，草稿已保留。');
        // The runtime restores the exact text and uploaded attachments it cleared before dispatch.
        throw failure instanceof MessageNotSentError ? failure : new MessageNotSentError(failure instanceof Error ? failure.message : undefined);
      } finally {
        submitLock.current = false;
        if (mounted.current) { setSending(false); setSendingMode(null); }
      }
    },
  });
  const composerRuntime = runtime.thread.composer;
  const attachments = useSyncExternalStore(composerRuntime.subscribe, () => composerRuntime.getState().attachments);
  useEffect(() => composerRuntime.unstable_on('textChange', (change) => {
    draftRef.current = change.text;
    // A failed send may return ahead of newly typed text; persist that merged draft too.
    if (change.origin === 'return') onChangeRef.current(change.text);
  }), [composerRuntime]);
  useEffect(() => { composerRuntime.setText(value); }, [composerRuntime, value]);
  const locked = !active || disabled || busy || sending;
  const uploading = attachments.some((attachment) => attachment.status.type === 'running');
  const failed = attachments.some((attachment) => attachment.status.type === 'incomplete');
  const showStop = Boolean(isExecuting && onStop) && !value.trim() && attachments.length === 0 && voice.state === 'idle';
  const filteredMentions = mentionStart === null ? [] : mentions.filter((option) => option.label.toLowerCase().includes(mentionQuery.toLowerCase()));

  const addFiles = (files: File[]) => {
    if (locked || attachmentMode === 'disabled') return;
    const available = Math.max(0, 10 - composerRuntime.getState().attachments.length);
    if (files.length > available || files.some((file) => file.size > 10 * 1024 * 1024)) {
      setError(files.length > available ? '每条消息最多 10 个附件，请减少选择数量。' : '单个附件不能超过 10 MB。');
      return;
    }
    setError(null);
    files.forEach((file) => { void composerRuntime.addAttachment(file).catch((failure) => { if (mounted.current) setError(failure instanceof Error ? failure.message : '添加附件失败'); }); });
  };
  const remove = async (attachment: Attachment) => {
    const index = composerRuntime.getState().attachments.findIndex((entry) => entry.id === attachment.id);
    // Invalidate the upload before awaiting the library's removal, so a late response cannot retain it.
    releaseAttachment(attachment.id);
    if (index >= 0) await composerRuntime.getAttachmentByIndex(index).remove();
  };
  const retryUpload = async (attachment: Attachment) => {
    const file = attachment.file;
    await remove(attachment);
    if (file) addFiles([file]);
  };
  const canSubmit = Boolean(value.trim() || attachments.length);
  const effectiveSubmitLabel = isExecuting
    ? (submitLabel && submitLabel !== '发送' && submitLabel !== '排队发送' ? submitLabel : '引导执行')
    : submitLabel;

  const submit = (chosenMode?: ComposerSendMode) => {
    if (submitLock.current || locked || sendDisabled || uploading || failed || voice.state !== 'idle' || !canSubmit || !composerRuntime.getState().canSend) return;
    mode.current = chosenMode;
    composerRuntime.send();
  };

  const form = <div className="aui-office-composer-shell aui-office-composer-panel">
    {runningTargets && runningTargets.length > 0 && (
      <div className="aui-office-composer-running-dock aui-office-composer-running" aria-label="正在运行的 Agent">
        {runningTargets.map((target) => (
          <div key={target.id} className="office-running-capsule">
            <span className="office-running-capsule-avatar">
              <AnimalAvatar animalId={target.animalId} role={target.role} size={22} agent={target.agent} />
            </span>
            <span className="office-running-capsule-status">
              <strong>{target.label}</strong>
              <span> · 正在执行</span>
            </span>
            {runningTargets.length > 1 && onStopTarget && (
              <button
                type="button"
                className="office-running-capsule-stop"
                aria-label={`停止 ${target.label}`}
                title={`停止 ${target.label}`}
                onClick={() => onStopTarget(target.workItemId ?? undefined)}
              >
                <Square size={11} />
              </button>
            )}
          </div>
        ))}
      </div>
    )}
    <ComposerPrimitive.Root ref={composer} className="aui-office-composer" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      {options && <div className="aui-office-composer-options">{options}</div>}
      {attachments.length > 0 && <ul className="aui-office-composer-attachments" aria-label="待发送附件">
        {attachments.map((attachment) => <li key={attachment.id} className={`aui-office-composer-attachment ${attachment.status.type === 'incomplete' ? 'is-failed' : ''}`}>
          {previews.current.get(attachment.id) ? <img src={previews.current.get(attachment.id)} alt={attachment.name} /> : <FileText size={20} aria-hidden />}
          <span className="aui-office-composer-attachment-name" title={attachment.name}>{attachment.name}<small>{attachment.status.type === 'running' ? '上传中…' : attachment.status.type === 'incomplete' ? attachment.status.message : '已上传'}</small></span>
          {attachment.status.type === 'incomplete' && <button type="button" aria-label={`重试上传 ${attachment.name}`} disabled={locked} onClick={() => void retryUpload(attachment)}><RotateCcw size={15} /></button>}
          <button type="button" aria-label={`移除 ${attachment.name}`} disabled={locked} onClick={() => void remove(attachment)}><X size={15} /></button>
        </li>)}
      </ul>}
      <div className="aui-office-composer-mention-wrap">
        <ComposerPrimitive.Input ref={textarea} aria-label="消息内容" submitMode="ctrlEnter" cancelOnEscape={false} addAttachmentOnPaste={false} minRows={2} maxRows={6} onChange={(event) => { onChange(event.target.value); syncMention(event.target); }} placeholder={runningLabel ? `给 ${runningLabel} 发送引导或排队消息…` : placeholder} disabled={!active || disabled} maxLength={20000} onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          handleMentionKeys(event);
          // Office can steer a running server task; the library's default keyboard handler only sends while idle.
          if (!event.defaultPrevented && event.key === 'Enter' && !event.shiftKey && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            submit();
          }
        }} onBlur={() => setMentionStart(null)} onPaste={(event) => {
          const files = Array.from(event.clipboardData.files);
          if (files.length && attachmentMode === 'enabled') { event.preventDefault(); addFiles(files); }
        }} />
        {mentionStart !== null && filteredMentions.length > 0 && <div className="aui-office-composer-mentions" aria-label="提及 Agent">{filteredMentions.map((option, index) => <button key={option.id} type="button" aria-selected={index === Math.min(mentionIndex, filteredMentions.length - 1)} onMouseDown={(event) => { event.preventDefault(); chooseMention(option); }}><AnimalAvatar animalId={option.animalId} role={option.role} size={22} agent={option.agent} /><span>{option.label}</span></button>)}</div>}
      </div>
      {(error || voice.state !== 'idle') && <div className="aui-office-composer-status" role={error ? 'alert' : 'status'}>{error || (voice.state === 'recording' ? voice.partialTranscript || '正在听，请说话…' : '正在转写语音…')}</div>}
      <div className="aui-office-composer-toolbar">
        <div className="aui-office-composer-tools">
          {attachmentMode === 'enabled' && <>
            <input ref={imageInput} aria-label="选择图片" type="file" accept="image/*" multiple hidden onChange={(event) => { addFiles(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
            <input ref={fileInput} aria-label="选择附件" type="file" multiple hidden onChange={(event) => { addFiles(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
          </>}
          {(attachmentMode === 'enabled' || toolbarOptions || onConfigureRoles) && <details className="aui-office-composer-add" onToggle={(event) => { if (event.currentTarget.open) cancelVoice(); }}>
            <summary aria-label="添加内容与选项" title="添加内容与选项"><Plus size={21} aria-hidden /></summary>
            <div className="aui-office-composer-add-options">
              {attachmentMode === 'enabled' && <>
                <button type="button" aria-label="添加图片" disabled={locked} onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); imageInput.current?.click(); }}><ImagePlus size={18} />添加图片</button>
                <button type="button" aria-label="添加附件" disabled={locked} onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); fileInput.current?.click(); }}><Paperclip size={18} />添加附件</button>
              </>}
              {onConfigureRoles && <button type="button" disabled={locked} onClick={onConfigureRoles}>配置角色</button>}
              {toolbarOptions && <div className="aui-office-composer-toolbar-options">{toolbarOptions}</div>}
            </div>
          </details>}
          <button type="button" aria-label={voice.state === 'recording' ? '结束语音输入' : '语音输入'} title={voice.state === 'recording' ? '结束语音输入' : '语音输入'} className={voice.state === 'recording' ? 'is-recording' : ''} disabled={(locked && voice.state !== 'recording') || voice.state === 'transcribing'} onClick={() => {
            if (!hasNativeVoice() && !navigator.mediaDevices?.getUserMedia) { setError('当前浏览器无法访问麦克风，请使用 HTTPS 或在 Android 测试版内使用语音输入。'); return; }
            setError(null); voice.toggle();
          }}>{voice.state === 'transcribing' ? <LoaderCircle size={19} className="aui-office-composer-spin" /> : voice.state === 'recording' ? <Square size={17} /> : <Mic size={19} />}</button>
          {onPermissionModeChange && <ComposerPermissionPicker permissionMode={permissionMode} permissionModes={permissionModes} providerLabel={providerLabel} onChange={onPermissionModeChange} disabled={locked} />}
        </div>
        <div className="aui-office-composer-submit-actions">{showStop ? (
          <ComposerPrimitive.Cancel className="aui-office-composer-send aui-office-composer-stop" aria-label="停止当前角色" title="停止当前角色" disabled={!active || disabled}><Square size={18} /></ComposerPrimitive.Cancel>
        ) : isExecuting ? (
          <>
            <button
              type="button"
              className="aui-office-composer-queue-btn"
              aria-label="加入队列"
              title="加入待执行队列"
              disabled={locked || sendDisabled || uploading || failed || voice.state !== 'idle' || !canSubmit}
              onClick={() => void submit('queue')}
            >
              {sending && sendingMode === 'queue' ? <LoaderCircle size={14} className="aui-office-composer-spin" /> : null}
              <span>加入队列</span>
            </button>
            <button
              type="button"
              className="sr-only"
              aria-label="排队发送"
              title="排队发送"
              disabled={locked || sendDisabled || uploading || failed || voice.state !== 'idle' || !canSubmit}
              onClick={() => void submit('queue')}
              tabIndex={-1}
            >
              排队发送
            </button>
            {/* Office queue/steer are server operations; dispatch through the shared native composer without a second client queue. */}
            <button
              type="button"
              onClick={() => submit(hasRunningTargets ? 'steer' : undefined)}
              className="aui-office-composer-send aui-office-composer-steer"
              aria-label={effectiveSubmitLabel}
              title={effectiveSubmitLabel}
              disabled={locked || sendDisabled || uploading || failed || voice.state !== 'idle' || !canSubmit}
            >
              {sending && sendingMode !== 'queue' ? <LoaderCircle size={20} className="aui-office-composer-spin" /> : <ArrowUp size={22} />}
            </button>
          </>
        ) : (
          <ComposerPrimitive.Send
            className="aui-office-composer-send"
            aria-label={effectiveSubmitLabel}
            title={effectiveSubmitLabel}
            disabled={locked || sendDisabled || uploading || failed || voice.state !== 'idle' || !canSubmit}
          >
            {sending || busy ? <LoaderCircle size={20} className="aui-office-composer-spin" /> : <ArrowUp size={22} />}
          </ComposerPrimitive.Send>
        )}</div>
      </div>
    </ComposerPrimitive.Root>
  </div>;
  return <AssistantRuntimeProvider runtime={runtime}>{children ? children(form) : form}</AssistantRuntimeProvider>;
}
