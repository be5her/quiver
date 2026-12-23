import type { ClipboardApi } from '@quiver/core';

/** What the host put in the clipboard during the smoke, oldest first. The smoke never writes the real one, which holds what the user copied. */
export const clipboardWrites: string[] = [];

export const fakeClipboard: ClipboardApi = {
  writeText: async (text) => {
    clipboardWrites.push(text);
  },
};
