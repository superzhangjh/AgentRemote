import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';

import type { ProviderModelOption } from '@/shared/types';
import { groupOpenCodeModels } from '@/shared/utils';
import { DEFAULT_EFFORT_VALUE } from '@/shared/constants';
import { usePopoverMenuAnchor } from '@/shared/hooks/usePopoverMenuAnchor';
import {
  PopoverMenuHeading,
  PopoverMenuItem,
  PopoverMenuSeparator,
  PopoverMenuSurface,
} from '@/shared/ui';

type EffortOption = NonNullable<ProviderModelOption['effort']>['values'][number];

/**
 * Formats a missing catalog label without hiding the OpenCode billing channel.
 * Only the display string changes; the selection value keeps its routing prefix.
 */
const formatModelLabel = (value: string): string => {
  const separatorIndex = value.indexOf('/');
  if (separatorIndex <= 0 || separatorIndex === value.length - 1) return value;
  const channel = value.slice(0, separatorIndex);
  const name = value.slice(separatorIndex + 1);
  return channel === 'opencode-go' ? `${name} · Go`
    : channel === 'opencode' ? `${name} · Zen` : name;
};

type ComposerModelMenuProps = {
  effort: string;
  /** Effort values the active provider/model actually accepts; empty hides the section. */
  effortOptions: EffortOption[];
  onSelectEffort: (effort: string) => void;
  model: string;
  /** Model catalog for the active provider; empty hides the section. */
  modelOptions: ProviderModelOption[];
  onSelectModel: (model: string) => void;
  modelsLoading: boolean;
  fastMode?: boolean;
  onToggleFastMode?: () => void;
};

/**
 * Rendered by chat's ChatComposer as the popover for choosing the active
 * provider's model and reasoning effort for the next turn.
 */
function ComposerModelMenu({
  effort,
  effortOptions,
  onSelectEffort,
  model,
  modelOptions,
  onSelectModel,
  modelsLoading,
  fastMode,
  onToggleFastMode,
}: ComposerModelMenuProps) {
  const { t } = useTranslation('chat');
  const [isOpen, setIsOpen] = useState(false);
  const [isModelSectionOpen, setIsModelSectionOpen] = useState(false);
  const close = useCallback(() => setIsOpen(false), []);
  const { triggerRef, menuRef, anchor, updateAnchor } = usePopoverMenuAnchor(isOpen, close);

  // The model list starts collapsed every time the menu opens, the way Codex
  // shows reasoning first and keeps the longer model list one click away.
  useEffect(() => {
    if (!isOpen) {
      setIsModelSectionOpen(false);
    }
  }, [isOpen]);

  const defaultEffortLabel = t('composer.effortDefault', { defaultValue: 'Default' });
  const resolvedEffortOptions = useMemo<EffortOption[]>(
    () => (effortOptions.length > 0 ? [{ value: DEFAULT_EFFORT_VALUE }, ...effortOptions] : []),
    [effortOptions],
  );
  const effortLabel = effort === DEFAULT_EFFORT_VALUE ? defaultEffortLabel : effort;

  const modelGroups = useMemo(() => groupOpenCodeModels(modelOptions), [modelOptions]);

  const selectedModelOption = useMemo(
    () => modelOptions.find((option) => option.value === model) ?? null,
    [model, modelOptions],
  );
  const modelLabel = selectedModelOption?.label || (model
    ? formatModelLabel(model)
    : t('composer.sessionModel', { defaultValue: '沿用会话模型' }));

  const hasEffortSection = resolvedEffortOptions.length > 0;
  const hasModelSection = modelOptions.length > 0 || modelsLoading;
  if (!hasEffortSection && !hasModelSection) {
    return null;
  }

  const triggerLabel = hasModelSection ? modelLabel : effortLabel;
  const ariaLabel = t('composer.modelMenu', {
    defaultValue: 'Select model and reasoning effort',
  });

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          updateAnchor();
          setIsOpen((current) => !current);
        }}
        className="flex h-8 max-w-36 shrink-0 items-center gap-1 rounded-lg border border-border/60 bg-muted/40 px-2 text-xs font-medium text-foreground transition-colors hover:bg-muted sm:max-w-56"
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-label={ariaLabel}
        title={ariaLabel}
      >
        <span className="truncate">{triggerLabel}</span>
        {hasModelSection && hasEffortSection && effort !== DEFAULT_EFFORT_VALUE && (
          <span className="hidden shrink-0 capitalize text-muted-foreground sm:inline">· {effortLabel}</span>
        )}
      </button>

      {isOpen && anchor && createPortal(
        <PopoverMenuSurface anchor={anchor} menuRef={menuRef} ariaLabel={ariaLabel}>
          {onToggleFastMode && (
            <>
              <PopoverMenuItem
                label={t('composer.fastMode', { defaultValue: 'Fast mode' })}
                isSelected={Boolean(fastMode)}
                onSelect={onToggleFastMode}
              />
              <PopoverMenuSeparator />
            </>
          )}
          {hasEffortSection && (
            <>
              <PopoverMenuHeading>
                {t('composer.reasoning', { defaultValue: 'Reasoning' })}
              </PopoverMenuHeading>
              {resolvedEffortOptions.map((option) => (
                <PopoverMenuItem
                  key={option.value}
                  label={option.value === DEFAULT_EFFORT_VALUE ? defaultEffortLabel : option.value}
                  description={option.description}
                  isSelected={option.value === effort}
                  onSelect={() => {
                    onSelectEffort(option.value);
                  }}
                  className="capitalize"
                />
              ))}
            </>
          )}

          {hasModelSection && (
            <>
              {hasEffortSection && <PopoverMenuSeparator />}
              <PopoverMenuItem
                role="menuitem"
                label={modelLabel}
                isSelected={false}
                onSelect={() => setIsModelSectionOpen((current) => !current)}
                trailing={
                  isModelSectionOpen
                    ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                    : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                }
                className="text-muted-foreground"
              />

              {isModelSectionOpen && (
                <>
                  <PopoverMenuHeading>
                    {t('composer.model', { defaultValue: 'Model' })}
                  </PopoverMenuHeading>
                  {modelOptions.length === 0 && modelsLoading && (
                    <p className="px-2.5 py-1.5 text-sm text-muted-foreground">
                      {t('composer.loadingModels', { defaultValue: 'Loading models…' })}
                    </p>
                  )}
                  {modelGroups.map((group) => (
                    <div key={group.key} role="group" aria-label={group.label ?? undefined}>
                      {group.label && <PopoverMenuHeading>{group.label}</PopoverMenuHeading>}
                      {group.options.map((option) => (
                        <PopoverMenuItem
                          key={option.value}
                          label={option.label || formatModelLabel(option.value)}
                          isSelected={option.value === model}
                          onSelect={() => {
                            onSelectModel(option.value);
                          }}
                        />
                      ))}
                    </div>
                  ))}
                </>
              )}
            </>
          )}
        </PopoverMenuSurface>,
        document.body,
      )}
    </>
  );
}

/** Memoized: the composer re-renders on every keystroke and none of this menu's props change while typing. */
export default memo(ComposerModelMenu);
