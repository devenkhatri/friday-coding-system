import type { ImportUpload } from '../../api';

// Moving work between Fridays. An export is a plain JSON file, so it can be
// emailed, committed, or opened in an editor to see exactly what is being handed
// over - which matters when the thing being handed over is somebody's work.
//
// This module holds what every portability button needs: staging a file once,
// and downloading an export.

// A file is uploaded once: it goes as the raw request body, not JSON, so it
// never runs into the API's small default body limit before the server's own
// large-upload route sees it - the same reason an attachment upload never
// carries that content type either. The server parses it exactly once and
// hands back a token that every later route (preview, confirm) refers to
// instead of the file itself.
export async function uploadImport(file: File): Promise<ImportUpload> {
  const res = await fetch('/api/imports', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
    credentials: 'same-origin',
  });
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = typeof data === 'object' && data !== null ? (data as { error?: unknown }).error : undefined;
    throw new Error(typeof message === 'string' ? message : `upload failed (${res.status})`);
  }
  return data as ImportUpload;
}

// Ask the browser to save what a GET returns, keeping the filename the server
// chose. Done through fetch rather than a plain link so an error comes back as a
// message instead of a downloaded file full of JSON error text. The caught error
// is handed to the caller unchanged (usually toastError) rather than turned into
// a string here, so every portability button reports failures the same way.
export async function download(url: string, fallbackName: string, onError: (err: unknown) => void): Promise<void> {
  try {
    const res = await fetch(url);
    if (!res.ok) {
      const body: unknown = await res.json().catch(() => ({}));
      throw new Error((body as { error?: string }).error ?? `export failed (${res.status})`);
    }
    const disposition = res.headers.get('content-disposition') ?? '';
    const name = /filename="([^"]+)"/.exec(disposition)?.[1] ?? fallbackName;
    const blob = await res.blob();
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(href);
  } catch (err) {
    onError(err);
  }
}
