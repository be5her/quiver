/** The statuses the request history can be narrowed to. */
export const STATUS_FILTERS = [
  { value: 'all', label: 'Any status' },
  { value: '2xx', label: '2xx' },
  { value: '3xx', label: '3xx' },
  { value: '4xx', label: '4xx' },
  { value: '5xx', label: '5xx' },
  { value: 'failed', label: 'Failed' },
  { value: 'cancelled', label: 'Cancelled' },
] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number]['value'];
