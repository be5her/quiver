import { inject } from '@angular/core';
import { linkTarget, linkText, type LinkTarget } from '@quiver/ui';
import { z } from 'zod';
import { AgentsState } from './agents/agents-state';
import { SETTINGS_SECTIONS } from './settings/sections';
import { ShellActions } from './shell-actions';

/** What links open of the shell's own tabs. Call in an injection context. */
export function shellLinks(): Record<string, LinkTarget> {
  const shell = inject(ShellActions);
  const agents = inject(AgentsState);
  return {
    'shell.settings': linkTarget({
      item: false,
      global: true,
      params: z.object({ section: z.enum(SETTINGS_SECTIONS.map((s) => s.key)).optional() }),
      open: (_item, { section }) => shell.openSettings(section),
      ofTab: (data) => ({ params: { section: linkText(data['section']) } }),
    }),
    'shell.agents': linkTarget({ item: false, global: true, open: () => agents.openTab(), ofTab: () => ({}) }),
  };
}
