/** Default Ollama endpoint. The only host LocalPilot ever talks to unless the user reconfigures it. */
export const DEFAULT_OLLAMA_BASE_URL = 'http://localhost:11434';

/**
 * Normalises a user-supplied base URL (trims whitespace and trailing slashes) and rejects
 * anything that is not plain http(s), so later request builders can safely append paths.
 */
export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  const url = new URL(trimmed);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported protocol in model endpoint: ${url.protocol}`);
  }
  return trimmed;
}
