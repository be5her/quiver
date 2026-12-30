import { inject } from '@angular/core';
import { QuiverError, writeLinkValues } from '@quiver/core';
import { DeepLinks, LinkValuesSchema, defineModuleUI, linkTarget, linkText } from '@quiver/ui';
import { Wrench } from 'lucide';
import { z } from 'zod';
import { ToolTabs } from './tool-tabs';
import { TOOLS, changedForm, changedOptions, readToolLink } from './tools';

export const toolsModuleUI = defineModuleUI({
  id: 'tools',
  title: 'Tools',
  icon: Wrench,
  order: 90,
  availability: 'always',
  sidebar: () => import('./tools-sidebar').then((m) => m.ToolsSidebar),
  tabs: { 'tools.tool': () => import('./tool-tab').then((m) => m.ToolTab) },
  actions: () => {
    const toolTabs = inject(ToolTabs);
    return TOOLS.map((tool) => ({ id: `tools.open.${tool.id}`, title: `Tool: ${tool.title}`, group: 'Tools', description: tool.description, run: () => toolTabs.open(tool) }));
  },
  links: () => {
    const toolTabs = inject(ToolTabs);
    const links = inject(DeepLinks);
    return {
      // The converters run here as they do while typing. A DNS lookup and a network scan are filled in, and wait for
      // their button.
      'tools.tool': linkTarget({
        item: true,
        global: true,
        lines: ['input'],
        params: z.object({ input: z.string().optional(), options: LinkValuesSchema.optional() }),
        find: async (id, _workspaceId, link) => {
          const tool = TOOLS.find((t) => t.id === id);
          if (!tool) throw new QuiverError('NOT_FOUND', 'This Quiver has no such tool');
          const read = readToolLink(tool, link);
          if ('problem' in read) throw new QuiverError('INVALID_INPUT', read.problem);
          return { id, tool, values: read.values };
        },
        open: ({ id, tool, values }, { input, options }) => {
          if (!input && !options) toolTabs.open(tool);
          else links.openTab({ type: 'tools.tool', title: tool.title, data: { id, input, options: values } });
        },
        ofTab: ({ id, input, options }) => {
          const tool = TOOLS.find((t) => t.id === id);
          const values = (options ?? {}) as Record<string, string | boolean | number>;
          return tool ? { id: tool.id, params: { input: linkText(input), options: writeLinkValues(tool.options ? changedOptions(tool, values) : changedForm(values)) } } : null;
        },
      }),
    };
  },
});
