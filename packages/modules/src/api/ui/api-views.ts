/** The sections of a request's tab; the first is how it opens. */
export const REQUEST_SECTIONS = ['params', 'headers', 'body', 'auth', 'capture', 'checks', 'settings', 'notes'] as const;
export type RequestSection = (typeof REQUEST_SECTIONS)[number];

/** The ways to read a GraphQL schema; the first is how it opens. */
export const SCHEMA_VIEWS = ['explore', 'sdl'] as const;
