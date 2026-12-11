import { useEffect, useState } from 'react';
import { api } from '@/shared/api';
import { ImageLightbox } from '@/modules/chat/transcript/ChatMessageImages';
import { localImageLabel, normalizeLocalImageSource } from '@/modules/chat/utils/localImages';

/** Used by chat Markdown to load Mac images through authenticated HTTP on every device. */
export function MarkdownImage({ src = '', alt = '', link = false }: { src?: string; alt?: string; link?: boolean }) {
  // `file://` URLs, percent-encoded paths and absolute paths all address the
  // same Mac file; the API call uses the normalized filesystem path.
  const localPath = normalizeLocalImageSource(src);
  // Blob URLs carry authenticated local image responses into the browser image element.
  const [resolved, setResolved] = useState<string | null>(null);
  // Keep a readable fallback when the server cannot access an image.
  const [failed, setFailed] = useState(false);
  // Expanding images uses the same lightbox for desktop and phone.
  const [expanded, setExpanded] = useState(false);
  const label = alt || (localPath ? localImageLabel(localPath) : '');
  useEffect(() => {
    setResolved(null);
    setFailed(false);
    if (!localPath) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void api.assets.localImage(localPath, { signal: controller.signal }).then(async (response) => {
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
  }, [src, localPath]);
  const displaySrc = localPath ? resolved : src;
  if (failed) return <span role="status">图片无法加载：{label || src.split('/').pop()}</span>;
  if (!displaySrc) return <span role="status">正在加载图片…</span>;
  return <>
    <button type="button" onClick={() => setExpanded(true)} aria-label={`查看图片：${label}`} className={link ? 'text-blue-600 underline' : 'block max-w-full cursor-zoom-in'}>
      {link ? label : <img src={displaySrc} alt={label} onError={() => setFailed(true)} className="max-h-[60vh] max-w-full rounded-lg object-contain" />}
    </button>
    {expanded && <ImageLightbox src={displaySrc} alt={label || '图片预览'} onClose={() => setExpanded(false)} />}
  </>;
}
