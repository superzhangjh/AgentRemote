import { ChatMessageFiles, ChatMessageImages } from '@/modules/chat';
import type { ChatAttachment, ChatImage } from '@/shared/types';

/** Used by the office transcript to reuse authenticated image previews and native downloads. */
export function OfficeMessageAttachments({ attachments = [], images = [], files = [], projectId }: { attachments?: ChatAttachment[]; images?: ChatImage[]; files?: ChatAttachment[]; projectId?: string | null }) {
  const isImage = (attachment: ChatAttachment) => attachment.mimeType?.startsWith('image/') || /\.(gif|jpe?g|png|svg|webp)$/i.test(attachment.path ?? attachment.name ?? '');
  const allImages = [...images, ...attachments.filter(isImage)];
  const allFiles = [...files, ...attachments.filter((attachment) => !isImage(attachment))];
  if (!allImages.length && !allFiles.length) return null;
  return <div className="office-message-attachments"><ChatMessageImages images={allImages} projectId={projectId} /><ChatMessageFiles files={allFiles} /></div>;
}
