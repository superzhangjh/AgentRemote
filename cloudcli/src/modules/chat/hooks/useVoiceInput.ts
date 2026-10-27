import { useCallback, useEffect, useRef, useState } from 'react';

import { transcribeVoice } from '@/shared/api';
import {
  cancelNativeVoice,
  hasNativeVoice,
  startNativeVoice,
  stopNativeVoice,
  subscribeNativeVoice,
} from '@/shared/nativeVoice';
import type { VoiceInputState } from '@/shared/types';

// Mobile-safe recording: iOS Safari 18.4+ supports webm/opus; older iOS needs mp4.
const MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
  'audio/ogg',
];

function pickMime(): string {
  for (const t of MIME_CANDIDATES) {
    try {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(t)) return t;
    } catch {
      /* isTypeSupported can throw on some iOS versions */
    }
  }
  return '';
}


/**
 * Used by chat and agent-office composers for push-to-talk dictation. Inside the Android shell it drives the native on-device
 * recognizer through the bridge in `shared/nativeVoice`; in a browser it records the
 * mic and uploads to /api/voice/transcribe (an OpenAI-compatible speech-to-text
 * backend via the Express proxy). Either way the transcript returns through onTranscript.
 */
export function useVoiceInput(
  onTranscript: (text: string, send?: boolean) => void,
  onError?: (msg: string) => void,
) {
  const [state, setState] = useState<VoiceInputState>('idle');
  const [level, setLevel] = useState(0);
  const [partialTranscript, setPartialTranscript] = useState('');
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const cancelledRef = useRef(false);
  const startingRef = useRef(false);
  // A cancelled browser transcription must not write into a later recording's draft.
  const generationRef = useRef(0);
  // Whether the in-progress stop should auto-send the transcript (vs just fill the box).
  const sendRef = useRef(false);
  // Native recognition is decided once per mount; the shell does not appear mid-session.
  const nativeRef = useRef(hasNativeVoice());
  // Native events arrive asynchronously through a global bridge, so callbacks and the
  // send intent are kept in refs to avoid resubscribing on every render.
  const nativeTranscriptRef = useRef(onTranscript);
  const nativeErrorRef = useRef(onError);
  const nativeSendRef = useRef(false);
  const nativeActiveRef = useRef(false);
  // Keeps ownership while native final recognition is pending after stop().
  const nativePendingRef = useRef(false);

  useEffect(() => {
    nativeTranscriptRef.current = onTranscript;
    nativeErrorRef.current = onError;
  }, [onTranscript, onError]);

  const stopTracks = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  };

  // Route native recognizer events into the same transcript/error callbacks.
  useEffect(() => {
    if (!nativeRef.current) return;
    return subscribeNativeVoice((event) => {
      if (!nativePendingRef.current) return;
      switch (event.type) {
        case 'final': {
          const shouldSend = nativeSendRef.current;
          nativeSendRef.current = false;
          nativeActiveRef.current = false;
          nativePendingRef.current = false;
          setState('idle');
          setLevel(0);
          setPartialTranscript('');
          if (event.text) nativeTranscriptRef.current(event.text, shouldSend);
          else nativeErrorRef.current?.('No speech detected');
          break;
        }
        case 'empty':
          nativeSendRef.current = false;
          nativeActiveRef.current = false;
          nativePendingRef.current = false;
          setState('idle');
          setLevel(0);
          setPartialTranscript('');
          nativeErrorRef.current?.('No speech detected');
          break;
        case 'error':
          nativeSendRef.current = false;
          nativeActiveRef.current = false;
          nativePendingRef.current = false;
          setState('idle');
          setLevel(0);
          setPartialTranscript('');
          nativeErrorRef.current?.(event.message || 'Transcription failed');
          break;
        case 'ready':
          setLevel(0);
          setPartialTranscript('');
          break;
        case 'processing':
          break;
        case 'partial':
          setPartialTranscript(event.text);
          break;
        case 'level':
          setLevel(Math.max(0, Math.min(1, event.level)));
          break;
        case 'recognizerError':
          nativeErrorRef.current?.(event.message);
          break;
      }
    });
  }, []);

  // Stop the mic or the native recognizer if the component unmounts mid-recording.
  useEffect(() => {
    cancelledRef.current = false;
    const usesNativeVoice = nativeRef.current;
    return () => {
      cancelledRef.current = true;
      startingRef.current = false;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      recorderRef.current = null;
      if (usesNativeVoice && nativePendingRef.current) cancelNativeVoice();
      nativeActiveRef.current = false;
      nativePendingRef.current = false;
    };
  }, []);

  const start = useCallback(async () => {
    if (nativeRef.current) {
      if (nativeActiveRef.current) return;
      nativeActiveRef.current = true;
      nativePendingRef.current = true;
      nativeSendRef.current = false;
      setLevel(0);
      setPartialTranscript('');
      setState('recording');
      startNativeVoice(typeof navigator !== 'undefined' ? navigator.language : undefined);
      return;
    }
    if (startingRef.current || (recorderRef.current && recorderRef.current.state !== 'inactive')) return;
    startingRef.current = true;
    cancelledRef.current = false;
    const generation = ++generationRef.current;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      if (cancelledRef.current || generation !== generationRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      const mimeType = pickMime();
      const rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      recorderRef.current = rec;
      chunksRef.current = [];

      rec.ondataavailable = (e) => {
        if (generation === generationRef.current && e.data.size > 0) chunksRef.current.push(e.data);
      };

      rec.onstop = async () => {
        if (cancelledRef.current || generation !== generationRef.current) return;
        stopTracks();
        // Capture and clear the send intent for this stop before any async work.
        const shouldSend = sendRef.current;
        sendRef.current = false;
        const type = rec.mimeType || 'audio/webm';
        const blob = new Blob(chunksRef.current, { type });
        if (blob.size < 800) {
          setState('idle');
          onError?.('Recording too short');
          return;
        }
        setState('transcribing');
        try {
          const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
          const res = await transcribeVoice(blob, `recording.${ext}`);
          if (!res.ok) throw new Error(`transcribe ${res.status}`);
          const data = await res.json();
          if (cancelledRef.current || generation !== generationRef.current) return;
          const text = String(data?.text || '').trim();
          if (text) onTranscript(text, shouldSend);
          else onError?.('No speech detected');
        } catch (e) {
          if (!cancelledRef.current && generation === generationRef.current) {
            onError?.(`Transcription failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        } finally {
          if (!cancelledRef.current && generation === generationRef.current) setState('idle');
        }
      };

      rec.start();
      setState('recording');
    } catch (e) {
      if (cancelledRef.current || generation !== generationRef.current) return;
      recorderRef.current = null;
      stopTracks();
      const err = e as { name?: string; message?: string };
      let msg = `Mic error: ${err?.message || e}`;
      if (err?.name === 'NotAllowedError') msg = 'Microphone access denied.';
      else if (err?.name === 'NotFoundError') msg = 'No microphone found.';
      onError?.(msg);
      setState('idle');
    } finally {
      if (generation === generationRef.current) startingRef.current = false;
    }
  }, [onTranscript, onError]);

  // Stop recording. Pass { send: true } to auto-send the transcript once it's ready.
  // Guard on the recorder's own state (not React state) so a double tap, or the mic
  // and Send buttons both firing, can't call stop() on an already-inactive recorder.
  const stop = useCallback((opts?: { send?: boolean }) => {
    if (nativeRef.current) {
      if (!nativeActiveRef.current) return;
      nativeSendRef.current = opts?.send ?? false;
      nativeActiveRef.current = false;
      setState('transcribing');
      stopNativeVoice();
      return;
    }
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') {
      sendRef.current = opts?.send ?? false;
      rec.stop();
    }
  }, []);

  const toggle = useCallback(() => {
    if (state === 'recording') stop();
    else if (state === 'idle') start();
  }, [state, start, stop]);

  // Office hides retained composers between tabs: discard the mic and any
  // in-flight transcription without clearing text or uploaded attachments.
  const cancel = useCallback(() => {
    cancelledRef.current = true;
    generationRef.current += 1;
    startingRef.current = false;
    sendRef.current = false;
    nativeSendRef.current = false;
    const cancelNative = nativeRef.current && nativePendingRef.current;
    nativeActiveRef.current = false;
    nativePendingRef.current = false;
    if (cancelNative) cancelNativeVoice();
    const recorder = recorderRef.current;
    if (recorder) {
      recorder.onstop = null;
      recorder.ondataavailable = null;
      if (recorder.state !== 'inactive') recorder.stop();
    }
    recorderRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    chunksRef.current = [];
    setState('idle');
    setLevel(0);
    setPartialTranscript('');
  }, []);

  return { state, toggle, stop, cancel, level, partialTranscript };
}
