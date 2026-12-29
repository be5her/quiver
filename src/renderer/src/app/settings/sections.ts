/** The sections of the Settings page, in order; the navigation on its left lists them. */
export const SETTINGS_SECTIONS = [
  { key: 'appearance', title: 'Appearance' },
  { key: 'background', title: 'Startup & background' },
  { key: 'agents', title: 'Agents & MCP' },
  { key: 'cli', title: 'Command line' },
  { key: 'network', title: 'Network' },
  { key: 'teleport', title: 'Teleport' },
  { key: 'variables', title: 'Global variables' },
  { key: 'about', title: 'Updates & about' },
] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]['key'];
