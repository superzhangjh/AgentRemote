import { useEffect, useState } from 'react';
import { api } from '@/shared/api';
import { ImageLightbox } from '@/modules/chat/transcript/ChatMessageImages';

/** Used by chat Markdown to load Mac images through authenticated HTTP on every device. */
export function MarkdownImage({ src = '', alt = '', link = false }: { src?: string; alt?: string; link?: boolean }) {
  // Blob URLs carry authenticated local image responses into the browser image element.
  const [resolved, setResolved] = useState<string | null>(null);
  // Keep a readable fallback when the server cannot access an image.
  const [failed, setFailed] = useState(false);
  // Expanding images uses the same lightbox for desktop and phone.
  const [expanded, setExpanded] = useState(false);
  const local = src.startsWith('/') && !src.startsWith('//');
  useEffect(() => {
    setResolved(null);
    setFailed(false);
    if (!local) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void api.assets.localImage(src, { signal: controller.signal }).then(async (response) => {
      if (!response.ok) throw new Error('Image unavailable');
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setResolved(objectUrl);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [src, local]);
  const displaySrc = local ? resolved : src;
  if (failed) return <span role="status">图片无法加载：{alt || src.split('/').pop()}</span>;
  if (!displaySrc) return <span role="status">正在加载图片…</span>;
  return <>
    <button type="button" onClick={() => setExpanded(true)} aria-label={`查看图片：${alt}`} className={link ? 'text-blue-600 underline' : 'block max-w-full cursor-zoom-in'}>
      {link ? alt : <img src={displaySrc} alt={alt} onError={() => setFailed(true)} className="max-h-[60vh] max-w-full rounded-lg object-contain" />}
    </button>
    {expanded && <ImageLightbox src={displaySrc} alt={alt || '图片预览'} onClose={() => setExpanded(false)} />}
  </>;
}
