import type { ClipboardApi } from '@quiver/core';

/** The part of Electron's clipboard this needs. */
export interface SystemClipboard {
  writeText(text: string): Promise<void>;
  readText(): Promise<string>;
}

/** The system may write its own line breaks. */
const lines = (text: string): string => text.replace(/\r\n/g, '\n');

/**
 * `host.clipboard` over the system's. A write is read back: on Windows it can fail without saying so while another
 * program holds the clipboard, and whoever pastes then pastes what was there before. What is read is compared here and
 * dropped; modules get no way to read. The error is always the same text, never the system's, which could quote what
 * was written.
 */
export function checkedClipboard(system: SystemClipboard): ClipboardApi {
  return {
    writeText: async (text) => {
      let there = false;
      try {
        await system.writeText(text);
        there = lines(await system.readText()) === lines(text);
      } catch {
        // Told apart from a failed write by nothing the caller could act on.
      }
      if (!there) throw new Error('The text did not get into the clipboard; another program may be holding it');
    },
  };
}
