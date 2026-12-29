import { inject, untracked } from '@angular/core';
import type { McpServerSummary } from '@quiver/core';
import { AppState, DeepLinks, HostBridge, defineModuleUI, linkTarget, linkText, tabId } from '@quiver/ui';
import { Plug } from 'lucide';
import { z } from 'zod';
import { McpActions, SERVER_VIEWS } from './mcp-actions';
import { McpRecording, RECORDER_TAB } from './mcp-recording';

export const mcpModuleUI = defineModuleUI({
  id: 'mcp',
  title: 'MCP inspector',
  icon: Plug,
  order: 40,
  availability: 'workspace',
  sidebar: () => import('./mcp-sidebar').then((m) => m.McpSidebar),
  tabs: {
    'mcp.server': () => import('./server-tab').then((m) => m.McpServerTab),
    [RECORDER_TAB]: () => import('./recorder-tab').then((m) => m.McpRecorderTab),
  },
  actions: () => {
    const mcp = inject(McpActions);
    const recording = inject(McpRecording);
    const app = inject(AppState);
    const hasWorkspace = () => untracked(app.hasWorkspace);
    return [
      { id: 'mcp.server.new', title: 'New MCP server (command)', group: 'MCP inspector', run: () => mcp.createServer('stdio'), when: hasWorkspace },
      { id: 'mcp.server.newHttp', title: 'New MCP server (HTTP)', group: 'MCP inspector', run: () => mcp.createServer('http'), when: hasWorkspace },
      { id: 'mcp.server.import', title: 'Import MCP servers from project files', group: 'MCP inspector', run: () => mcp.importServers(), when: hasWorkspace },
      { id: 'mcp.server.self', title: "Inspect Quiver's own MCP server", group: 'MCP inspector', run: () => mcp.addThisQuiver(), when: hasWorkspace },
      { id: 'mcp.recorder.open', title: 'Open the MCP call recorder', group: 'MCP inspector', keywords: ['record', 'agent', 'calls'], run: () => recording.openRecorderTab() },
      {
        id: 'mcp.recorder.start',
        title: 'Record the calls agents make to Quiver',
        group: 'MCP inspector',
        keywords: ['record', 'agent', 'mcp'],
        run: async () => {
          recording.openRecorderTab();
          await recording.start();
        },
      },
    ];
  },
  links: () => {
    const mcp = inject(McpActions);
    const links = inject(DeepLinks);
    const host = inject(HostBridge);
    return {
      // The server as saved: a link never connects to it, which for a command server would start the command.
      'mcp.server': linkTarget({
        item: true,
        params: z.object({ view: z.enum(SERVER_VIEWS).optional() }),
        find: (id, workspaceId) => host.invoke<McpServerSummary>('mcp.server.get', { id }, workspaceId),
        open: (server, { view }) => mcp.openServerTab(server, view),
        ofTab: tabId,
      }),
      // The calls agents made to this Quiver, as filtered: whoever opens it sees their own.
      [RECORDER_TAB]: linkTarget({
        item: false,
        global: true,
        params: z.object({ filter: z.string().optional(), agent: z.string().optional(), failed: z.literal('1').optional() }),
        open: (_item, shown) => links.openTab({ type: RECORDER_TAB, title: 'Call recorder', data: { key: 'recorder', ...shown } }),
        ofTab: (data) => ({ params: { filter: linkText(data['filter']), agent: linkText(data['agent']), failed: linkText(data['failed']) } }),
      }),
    };
  },
});
