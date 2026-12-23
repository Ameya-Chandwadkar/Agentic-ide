export function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${Math.max(0, Math.round(n / 1024))} KB`;
}

export function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

/** Short one-line preview of tool arguments for collapsed tool cards. */
export function previewArgs(args: unknown, max = 90): string {
  if (typeof args !== 'object' || args === null) return String(args ?? '');
  const o = args as Record<string, unknown>;
  const primary = o.path ?? o.command ?? o.pattern ?? o.query;
  const text = typeof primary === 'string' ? primary : JSON.stringify(args);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
