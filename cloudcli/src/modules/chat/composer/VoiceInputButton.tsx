import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Mic, Square, Loader2 } from 'lucide-react';

import { PromptInputButton } from '@/modules/chat/composer/PromptInput';
import type { VoiceInputState } from '@/shared/types';

type Props = {
  state: VoiceInputState;
  onToggle: () => void;
  errorMsg?: string | null;
  level: number;
  partialTranscript: string;
};

// Rendered by chat's ChatComposer next to the send button.
// Push-to-talk mic button (presentational). Recording state and the stop-and-send action
// are owned by the composer so the main Send button can drive them too. This button just
// starts recording and, while recording, stops and drops the transcript into the input box.
export default function VoiceInputButton({
  state,
  onToggle,
  errorMsg,
  level,
  partialTranscript,
}: Props) {
  const { t } = useTranslation('chat');
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [popupPosition, setPopupPosition] = useState<{ left: number; bottom: number } | null>(null);

  useEffect(() => {
    if (state !== 'recording' && state !== 'transcribing') {
      setPopupPosition(null);
      return;
    }
    const updatePosition = () => {
      const rect = anchorRef.current?.getBoundingClientRect();
      if (!rect) return;
      setPopupPosition({
        left: Math.max(8, Math.min(rect.left, window.innerWidth - 232)),
        bottom: window.innerHeight - rect.top + 8,
      });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [state]);

  const icon =
    state === 'recording' ? (
      <Square className="text-red-500" />
    ) : state === 'transcribing' ? (
      <Loader2 className="animate-spin" />
    ) : (
      <Mic />
    );

  return (
    <span ref={anchorRef} className="relative inline-flex">
      {(state === 'recording' || state === 'transcribing') && popupPosition && createPortal(
        <span
          role="status"
          className="fixed z-[9999] w-56 rounded-lg border bg-popover p-3 text-popover-foreground shadow-lg"
          style={{ left: popupPosition.left, bottom: popupPosition.bottom }}
        >
          <span className="mb-2 flex items-center gap-2 text-xs font-medium">
            <span className="h-2 w-2 animate-pulse rounded-full bg-red-500" />
            {state === 'recording' ? t('voice.listening') : t('voice.transcribing')}
          </span>
          <span
            className="mb-2 block h-1.5 overflow-hidden rounded-full bg-muted"
            aria-label={t('voice.soundLevel')}
          >
            <span
              className="block h-full rounded-full bg-emerald-500 transition-[width] duration-100"
              style={{ width: `${Math.round(level * 100)}%` }}
            />
          </span>
          <span className="block min-h-5 break-words text-xs text-muted-foreground">
            {partialTranscript || t(level > 0.03 ? 'voice.recognizing' : 'voice.speakNow')}
          </span>
        </span>,
        document.body,
      )}
      {errorMsg && (
        <span className="absolute bottom-full left-1/2 mb-1 -translate-x-1/2 whitespace-nowrap rounded bg-red-600 px-2 py-1 text-xs text-white shadow-lg">
          {errorMsg}
        </span>
      )}
      <PromptInputButton
        tooltip={{ content: state === 'recording' ? t('voice.stopRecording') : t('voice.input') }}
        onClick={(e: { preventDefault: () => void }) => {
          e.preventDefault();
          onToggle();
        }}
      >
        {icon}
      </PromptInputButton>
    </span>
  );
}
