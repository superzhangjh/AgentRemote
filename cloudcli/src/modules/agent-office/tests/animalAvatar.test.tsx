import { readFileSync } from 'node:fs';

import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';

import { AnimalAvatar } from '@/modules/agent-office/modals/AnimalAvatar';
import { WebChoicePicker } from '@/modules/agent-office/modals/WebChoicePicker';

// Vitest stubs CSS imports; inject the production styles for the actual positioning assertions.
const ROLE_STYLES = readFileSync('src/modules/agent-office/modals/role.css', 'utf8');
const COMPOSER_STYLES = readFileSync('src/modules/agent-office/office-composer.css', 'utf8');

let styles: HTMLStyleElement;
beforeEach(() => {
  styles = document.createElement('style');
  styles.textContent = `${ROLE_STYLES}\n${COMPOSER_STYLES}`;
  document.head.append(styles);
});
afterEach(() => { styles.remove(); });

test('an animal without an assigned Agent retains its standalone avatar and has no badge', () => {
  const { container, rerender } = render(<AnimalAvatar animalId="fox" size={36} />);
  expect(container.firstElementChild?.tagName.toLowerCase()).toBe('svg');
  expect(container.querySelector('.office-animal-avatar')?.getAttribute('width')).toBe('36');
  expect(container.querySelector('.office-avatar-agent')).toBeNull();
  rerender(<AnimalAvatar animalId="fox" size={36} agent="glm" />);
  expect(container.querySelector('.office-avatar-agent .office-agent-icon')?.getAttribute('data-agent')).toBe('glm');
  expect(container.querySelectorAll('.office-agent-icon')).toHaveLength(1);
  rerender(<AnimalAvatar animalId="fox" size={36} agent={null} />);
  expect(container.querySelector('.office-avatar-agent')).toBeNull();
});

test('job outfits and rank backgrounds are automatic and can be explicitly overridden', () => {
  const { container, rerender } = render(<AnimalAvatar animalId="fox" role={{ kind: 'worker', presetId: 'engineer' }} agent="glm" />);
  const avatar = () => container.querySelector('.office-animal-avatar')!;
  expect(avatar().getAttribute('data-accessory')).toBe('engineer');
  expect(avatar().getAttribute('data-level')).toBe('1');
  expect(avatar().querySelector('.office-avatar-accessory')).not.toBeNull();
  expect(avatar().querySelector('.office-avatar-outfit')).not.toBeNull();
  rerender(<AnimalAvatar animalId="fox" role={{ kind: 'boss', accessory: 'none', level: 2 }} agent="glm" />);
  expect(avatar().getAttribute('data-accessory')).toBe('none');
  expect(avatar().getAttribute('data-level')).toBe('2');
  expect(avatar().querySelector('.office-avatar-accessory')).toBeNull();
  expect(container.querySelector('.office-agent-icon')?.getAttribute('data-agent')).toBe('glm');
  rerender(<AnimalAvatar animalId="lion" role={{ kind: 'boss' }} />);
  expect(avatar().getAttribute('data-accessory')).toBe('leader');
  expect(avatar().getAttribute('data-level')).toBe('3');
  rerender(<AnimalAvatar animalId="rabbit" role={{ kind: 'worker', presetId: 'designer' }} />);
  expect(avatar().getAttribute('data-accessory')).toBe('designer');
});

test('the brand sits in the avatar bottom-right corner and retains smooth rendering in a mobile recipient picker', () => {
  const { container } = render(<div className="office-root"><div className="office-composer-options"><WebChoicePicker label="发送给" value="engineer" options={[{ value: 'engineer', label: '工程师', animalId: 'fox', agent: 'glm', note: '接口检查' }]} onChange={() => {}} /></div></div>);
  const selected = screen.getByLabelText('发送给');
  const avatar = selected.querySelector('.office-role-avatar') as HTMLElement;
  const badge = avatar.querySelector('.office-avatar-agent') as HTMLElement;
  const animal = avatar.querySelector('.office-animal-avatar')!;
  const brand = badge.querySelector('.office-agent-brand')!;
  expect(getComputedStyle(avatar).position).toBe('relative');
  expect(getComputedStyle(avatar).width).toBe('22px');
  expect(getComputedStyle(avatar).overflow).not.toBe('hidden');
  expect(getComputedStyle(badge).position).toBe('absolute');
  expect(getComputedStyle(badge).right).toBe('-10%');
  // The badge hangs below the avatar's bottom edge, so the offset is negative and proportional to the avatar.
  expect(getComputedStyle(badge).bottom).toBe('-16%');
  expect(getComputedStyle(animal).imageRendering).toBe('pixelated');
  expect(getComputedStyle(brand).imageRendering).toBe('auto');
  expect(animal.getAttribute('shape-rendering')).toBe('crispEdges');
  expect(brand.getAttribute('shape-rendering')).not.toBe('crispEdges');
  expect(selected.querySelectorAll('.office-agent-icon')).toHaveLength(1);
  expect(selected.querySelector('.office-choice-identity > .office-agent-icon')).toBeNull();
  expect(container.querySelectorAll('.office-role-avatar .office-avatar-agent')).toHaveLength(2);
});

test('job accessories retain large silhouettes and distinct tools in compact avatars', () => {
  const { container, rerender } = render(<AnimalAvatar animalId="fox" size={24} role={{ kind: 'worker', accessory: 'engineer' }} />);
  expect(container.querySelector('.office-avatar-tool')?.getAttribute('data-tool')).toBe('wrench');
  expect(container.querySelector('.office-avatar-accessory rect[width="36"][height="4"]')).not.toBeNull();
  rerender(<AnimalAvatar animalId="fox" size={24} role={{ kind: 'worker', accessory: 'designer' }} />);
  expect(container.querySelector('.office-avatar-tool')?.getAttribute('data-tool')).toBe('palette');
  rerender(<AnimalAvatar animalId="fox" size={24} role={{ kind: 'worker', accessory: 'reviewer' }} />);
  expect(container.querySelector('.office-avatar-tool')?.getAttribute('data-tool')).toBe('clipboard');
  expect(container.querySelector('.office-avatar-accessory')?.getAttribute('stroke-width')).toBe('3');
  rerender(<AnimalAvatar animalId="fox" size={24} role={{ kind: 'worker', accessory: 'none' }} />);
  expect(container.querySelector('.office-avatar-tool')).toBeNull();
});
