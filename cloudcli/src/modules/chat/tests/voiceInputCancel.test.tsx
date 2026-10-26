import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { useVoiceInput } from '@/modules/chat/hooks/useVoiceInput';
import { transcribeVoice } from '@/shared/api';
import type { NativeVoiceEvent } from '@/shared/nativeVoice';

const native = vi.hoisted(() => ({ enabled: true, handler: (_event: NativeVoiceEvent) => {}, start: vi.fn(), stop: vi.fn(), cancel: vi.fn() }));
vi.mock('@/shared/nativeVoice', () => ({ hasNativeVoice: () => native.enabled, startNativeVoice: native.start, stopNativeVoice: native.stop, cancelNativeVoice: native.cancel, subscribeNativeVoice: (handler: (event: NativeVoiceEvent) => void) => { native.handler = handler; return () => {}; } }));
vi.mock('@/shared/api', () => ({ transcribeVoice: vi.fn() }));

beforeEach(() => { native.enabled = true; vi.clearAllMocks(); });
afterEach(() => { vi.unstubAllGlobals(); });

test('cancelling hidden native dictation discards late final events and a fresh recording still works', () => {
  const transcript = vi.fn();
  const error = vi.fn();
  const { result } = renderHook(() => useVoiceInput(transcript, error));
  act(() => { result.current.toggle(); });
  expect(result.current.state).toBe('recording');
  act(() => { result.current.stop(); });
  expect(result.current.state).toBe('transcribing');
  act(() => { result.current.cancel(); });
  expect(native.cancel).toHaveBeenCalledOnce();
  act(() => { native.handler({ type: 'final', text: '迟到的文字' }); });
  expect(transcript).not.toHaveBeenCalled();
  expect(result.current.state).toBe('idle');
  act(() => { result.current.toggle(); native.handler({ type: 'final', text: '新的文字' }); });
  expect(transcript).toHaveBeenCalledWith('新的文字', false);
  expect(error).not.toHaveBeenCalled();
});

test('native unmount cancels recognition even after stop while waiting for transcription', () => {
  const { result, unmount } = renderHook(() => useVoiceInput(vi.fn()));
  act(() => { result.current.toggle(); });
  act(() => { result.current.stop(); });
  unmount();
  expect(native.cancel).toHaveBeenCalledOnce();
});

test('a cancelled browser transcription cannot overwrite a later recording', async () => {
  native.enabled = false;
  const stopTrack = vi.fn();
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] })) } });
  class Recorder {
    static isTypeSupported() { return true; }
    state = 'inactive';
    mimeType = 'audio/webm';
    onstop: (() => void) | null = null;
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob([new Uint8Array(900)]) }); this.onstop?.(); }
  }
  vi.stubGlobal('MediaRecorder', Recorder);
  let finish: (response: Response) => void = () => {};
  vi.mocked(transcribeVoice).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const transcript = vi.fn();
  const { result } = renderHook(() => useVoiceInput(transcript));
  await act(async () => { result.current.toggle(); });
  act(() => { result.current.stop(); });
  expect(result.current.state).toBe('transcribing');
  act(() => { result.current.cancel(); });
  await act(async () => { result.current.toggle(); });
  expect(result.current.state).toBe('recording');
  await act(async () => { finish(new Response(JSON.stringify({ text: '上一段转写' }))); });
  expect(transcript).not.toHaveBeenCalled();
  expect(result.current.state).toBe('recording');
  act(() => { result.current.cancel(); });
  expect(stopTrack).toHaveBeenCalled();
});
