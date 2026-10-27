export { default as ChatInterface } from '@/modules/chat/ChatInterface';
export { Markdown } from '@/modules/chat/transcript/Markdown';
export { getClaudeSettings } from '@/modules/chat/utils/chatStorage';
export { ComposerToolsProvider, useComposerTools } from '@/modules/chat/context/ComposerToolsContext';
export { default as ComposerSessionTools } from '@/modules/chat/composer/ComposerSessionTools';
// Office reuses the established native/browser dictation and authenticated media views.
export { useVoiceInput } from '@/modules/chat/hooks/useVoiceInput';
export { default as ChatMessageImages } from '@/modules/chat/transcript/ChatMessageImages';
export { default as ChatMessageFiles } from '@/modules/chat/transcript/ChatMessageFiles';
