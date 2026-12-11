/**
 * Chat messages often reference images that live on the Mac: a screenshot the
 * agent read from `~/Desktop`, a generated preview inside a project, or a
 * `file://` URL copied from a desktop app. The phone cannot open those paths
 * itself, so the UI turns them into authenticated `/api/assets/local-image`
 * requests instead. These helpers are shared by chat Markdown rendering and
 * its inline-code image preview.
 */

const LOCAL_IMAGE_EXTENSION_PATTERN = /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$/i;

// Auto-detection is limited to folders that hold files on this Mac. Without
// this guard, prose such as `/api/assets/images/a.png` would be mistaken for a
// local screenshot and replaced by a failed preview.
const LOCAL_IMAGE_ROOT_PATTERN = /^(?:~\/|file:\/\/|\/(?:Users|home|tmp|private|var|Volumes|opt|srv|mnt|media)\/)/i;

// Characters that may wrap a path in prose but are not part of it. A trailing
// Chinese comma or full stop is common when the message itself is Chinese.
const TRAILING_PUNCTUATION_PATTERN = /[)\]}>.,;:!?，。；：！？、）】」』]+$/;

// A path must start at a token boundary so `https://host/a.png` is not mistaken
// for the local path `/host/a.png`.
const LEADING_BOUNDARY_PATTERN = /[\s([{（【"'`:：]/;

// Matches a `file://` URL or a posix absolute / home-relative path. The caller
// validates the extension after trimming punctuation.
const LOCAL_IMAGE_CANDIDATE_PATTERN = /(?:file:\/\/[^\s<>"'`，。；：！？、）】」』]+|(?:~\/|\/)[^\s<>"'`，。；：！？、）】」』]+)/gi;

/** Reads one path-like token and returns the local image path it represents. */
export function normalizeLocalImageSource(src: string | undefined | null): string | null {
  let value = typeof src === 'string' ? src.trim() : '';
  if (!value) {
    return null;
  }

  // Markdown allows angle brackets around destinations that contain spaces.
  if (value.startsWith('<') && value.endsWith('>')) {
    value = value.slice(1, -1).trim();
  }

  if (/^file:\/\//i.test(value)) {
    try {
      const fileUrl = new URL(value);
      // Only the local host is a filesystem reference; remote file hosts are
      // not something this server can open.
      if (fileUrl.hostname && fileUrl.hostname !== 'localhost') {
        return null;
      }
      value = decodeURIComponent(fileUrl.pathname);
    } catch {
      return null;
    }
  } else if (value.includes('%')) {
    // Percent-encoded Markdown destinations (for example `%20`) address the
    // same file as their decoded path.
    try {
      value = decodeURIComponent(value);
    } catch {
      // Keep the original text when it is not valid percent encoding.
    }
  }

  const isHomePath = value === '~' || value.startsWith('~/');
  const isAbsolutePath = value.startsWith('/') && !value.startsWith('//');
  if (!isHomePath && !isAbsolutePath) {
    return null;
  }
  return value;
}

/** Returns whether a value is a local image reference the chat can preview. */
export function isLocalImageReference(value: string | undefined | null): boolean {
  const normalized = normalizeLocalImageSource(value);
  return Boolean(normalized && LOCAL_IMAGE_EXTENSION_PATTERN.test(normalized) && LOCAL_IMAGE_ROOT_PATTERN.test(normalized));
}

/** Uses the decoded basename as a readable image label. */
export function localImageLabel(value: string): string {
  const normalized = normalizeLocalImageSource(value) ?? value;
  return normalized.split(/[\\/]/).pop() || '图片';
}

type MarkdownNode = {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  url?: string;
  alt?: string | null;
  title?: string | null;
  [key: string]: unknown;
};

// Link and image labels are already structured content; converting path text
// inside them would nest images where React Markdown expects link text.
const STRUCTURED_PARENT_TYPES = new Set(['link', 'linkReference', 'image', 'imageReference']);

function splitTextNode(value: string): MarkdownNode[] {
  const segments: MarkdownNode[] = [];
  let cursor = 0;

  for (const match of value.matchAll(LOCAL_IMAGE_CANDIDATE_PATTERN)) {
    const rawCandidate = match[0];
    const start = match.index ?? 0;
    const previousCharacter = start === 0 ? '' : value[start - 1];
    if (previousCharacter && !LEADING_BOUNDARY_PATTERN.test(previousCharacter)) {
      continue;
    }

    // Keep sentence punctuation outside the image URL.
    const candidate = rawCandidate.replace(TRAILING_PUNCTUATION_PATTERN, '');
    if (!isLocalImageReference(candidate)) {
      continue;
    }

    if (start > cursor) {
      segments.push({ type: 'text', value: value.slice(cursor, start) });
    }
    segments.push({
      type: 'image',
      url: candidate,
      alt: localImageLabel(candidate),
      title: null,
    });
    cursor = start + candidate.length;
  }

  if (segments.length === 0) {
    return [{ type: 'text', value }];
  }
  if (cursor < value.length) {
    segments.push({ type: 'text', value: value.slice(cursor) });
  }
  return segments;
}

function replaceTextChildren(node: MarkdownNode): void {
  if (!node.children || STRUCTURED_PARENT_TYPES.has(node.type)) {
    return;
  }

  const nextChildren: MarkdownNode[] = [];
  for (const child of node.children) {
    if (child.type === 'text' && typeof child.value === 'string') {
      nextChildren.push(...splitTextNode(child.value));
      continue;
    }
    replaceTextChildren(child);
    nextChildren.push(child);
  }
  node.children = nextChildren;
}

/**
 * Remark plugin used by the chat and agent-office Markdown renderer: every
 * local image path written as plain text becomes an image node, so phones load
 * the file through the authenticated asset route instead of showing a dead
 * Mac-only path.
 */
export function remarkLocalImages() {
  return (tree: MarkdownNode) => {
    replaceTextChildren(tree);
  };
}
