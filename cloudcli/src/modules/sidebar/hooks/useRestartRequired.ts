import { useState, useEffect } from 'react';

import { APP_VERSION } from '@/shared/constants';

/**
 * True while the running server process is older than the installed frontend
 * bundle — the package was updated on disk but the server was not restarted.
 * Used by the sidebar module to show its restart-required banner; the health
 * request is the module's only source for the running server version.
 */
export function useRestartRequired(): boolean {
  // Whether the running server predates the installed frontend bundle. Hidden
  // by default and only raised on a confirmed version mismatch.
  const [restartRequired, setRestartRequired] = useState(false);

  useEffect(() => {
    const fetchHealth = async () => {
      try {
        const response = await fetch('/health');
        const data = await response.json();
        // `data.version` is the version the server process is actually running.
        // APP_VERSION is baked into the frontend bundle at build time, so it
        // reflects the installed (on-disk) package. If they differ, the package
        // was updated but the server process was not restarted, and DB-backed
        // actions may silently fail until it is.
        if (typeof data.version === 'string' && data.version.length > 0) {
          setRestartRequired(data.version !== APP_VERSION);
        }
      } catch {
        // Health unreachable: keep the banner hidden rather than guessing.
      }
    };
    fetchHealth();
  }, []);

  return restartRequired;
}
