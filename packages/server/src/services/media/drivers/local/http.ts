import { MediaError } from '../../types.js';
import { errorMessage } from '../../../../util.js';

// Shared by the two local servers: a base URL from Settings, and a fetch that
// says "not answering" in the person's terms when the connection fails.

const REQUEST_TIMEOUT_MS = 30_000;

export function baseUrl(raw: string | null, what: string): string {
  const url = (raw ?? '').trim().replace(/\/+$/, '');
  if (!url) throw new MediaError('no_provider', `${what} has no URL: set it in Settings, Integrations.`);
  return url;
}

export async function request(
  what: string,
  url: string,
  init: RequestInit = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new MediaError('no_provider', `${what} is not answering at ${url}: is it running? (${errorMessage(err)}).`);
  }
}
