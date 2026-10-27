import type { ReactNode } from 'react';

import { cn } from '@/shared/utils';

type SettingsCardProps = {
  children: ReactNode;
  className?: string;
  divided?: boolean;
};

/** Used by the settings module's appearance, browser-use, git and tasks tabs to group related rows in a card. */
export default function SettingsCard({ children, className, divided }: SettingsCardProps) {
  return (
    <div
      className={cn(
        'rounded-2xl border border-border bg-card shadow-[0_2px_4px_hsl(var(--foreground)/0.02),0_8px_24px_hsl(var(--foreground)/0.04)]',
        divided && 'divide-y divide-border',
        className,
      )}
    >
      {children}
    </div>
  );
}
