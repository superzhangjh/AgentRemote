/** Android shell bridge for its bundled offline TTS model. */
type NativeTtsEvent = { type: 'loading' | 'playing' | 'ended' | 'error'; message?: string };
type NativeTtsChannel = { postMessage: (message: string) => void };

let handler: ((event: NativeTtsEvent) => void) | null = null;

function channel(): NativeTtsChannel | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as unknown as { AgentRemoteTts?: NativeTtsChannel }).AgentRemoteTts;
  return bridge && typeof bridge.postMessage === 'function' ? bridge : null;
}

export function hasNativeTts(): boolean {
  return channel() !== null;
}

export function subscribeNativeTts(next: (event: NativeTtsEvent) => void): () => void {
  handler = next;
  const global = window as unknown as Record<string, unknown>;
  const bridge = { dispatch: (event: NativeTtsEvent) => handler?.(event) };
  global.AgentRemoteTtsBridge = bridge;
  return () => {
    if (handler === next) handler = null;
    if (global.AgentRemoteTtsBridge === bridge) delete global.AgentRemoteTtsBridge;
  };
}

export function speakNativeTts(text: string): void {
  channel()?.postMessage(JSON.stringify({ action: 'speak', text }));
}

export function stopNativeTts(): void {
  channel()?.postMessage(JSON.stringify({ action: 'stop' }));
}
