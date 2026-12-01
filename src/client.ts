import {createElement, type ComponentType} from 'react';
import {AZURE_AUTH_PANEL} from './contract.js';

const label = 'Azure Account';
type Slot =
  | {name: 'main'; key: string}
  | {name: 'sidebar.panellist'; id: string; label(): string};

interface ClientContext {
  slots: {
    inject(name: Slot['name'], setup: () => () => void): void;
    register(slot: Slot, component: ComponentType): () => void;
  };
}

export const inject = ['slots'];

export function apply(ctx: ClientContext): void {
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
    {name: 'sidebar.panellist', id: AZURE_AUTH_PANEL, label: () => label},
    () => null,
  ));
  ctx.slots.inject('main', () => ctx.slots.register(
    {name: 'main', key: AZURE_AUTH_PANEL},
    () => createElement('section', null,
      createElement('h1', null, label),
      createElement('p', null, 'Azure account not connected.'),
      createElement('p', null, 'Sign-in is not available in this release candidate.'),
    ),
  ));
}
