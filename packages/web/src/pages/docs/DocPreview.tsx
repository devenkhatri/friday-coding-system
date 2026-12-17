import { useEffect } from 'react';
import type { Doc } from '../../api';
import { isFontType } from './helpers';

// The read-only view of a document the pane cannot edit as text: an image
// (an SVG included, shown through an img element so it can run no script), a
// PDF, video, audio, a font, or a download link for anything else.

const SAMPLE = 'The quick brown fox jumps over the lazy dog';
const GLYPHS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz 0123456789';

// A font is shown as a sample line set in that face. The face is registered
// through an @font-face rule pointing at the file's URL, in a style element
// that lives exactly as long as the preview.
function FontSample({ doc, fileUrl }: { doc: Doc; fileUrl: string }) {
  const family = `friday-doc-font-${doc.id}`;
  useEffect(() => {
    const style = document.createElement('style');
    style.textContent = `@font-face { font-family: "${family}"; src: url("${fileUrl}"); }`;
    document.head.appendChild(style);
    return () => {
      style.remove();
    };
  }, [family, fileUrl]);
  return (
    <div
      className="bg-panel border border-bord rounded-xl px-5 py-6 text-ink-strong break-words"
      style={{ fontFamily: `"${family}", sans-serif` }}
      data-testid="font-sample"
    >
      <div className="text-[28px] leading-tight">{SAMPLE}</div>
      <div className="text-[15px] leading-relaxed mt-3 text-ink">{GLYPHS}</div>
    </div>
  );
}

// A vector mark is often a single flat colour (currentColor, or white for a dark
// theme), which vanishes on either a dark or a light panel; a neutral checkerboard
// behind it shows a mark of any colour.
const CHECKER: React.CSSProperties = {
  backgroundColor: '#8a8f9c',
  backgroundImage: 'conic-gradient(#a3a8b4 25%, transparent 0 50%, #a3a8b4 0 75%, transparent 0)',
  backgroundSize: '16px 16px',
};

// A raster image shows at its own size up to the pane; a vector mark has no
// natural size worth trusting (a logo may declare 64px, or nothing at all), so it
// is scaled to fill the pane up to SVG_MAX_HEIGHT with its aspect ratio kept, and
// the checkerboard sits behind the whole image area rather than a small square.
const SVG_MAX_HEIGHT = 320;

function ImagePreview({ doc, fileUrl }: { doc: Doc; fileUrl: string }) {
  if (doc.media_type === 'image/svg+xml')
    return (
      <div className="border border-bord rounded-xl p-4 flex justify-center" style={CHECKER} data-testid="svg-preview">
        <img
          src={fileUrl}
          alt={doc.title}
          className="w-full object-contain"
          style={{ height: SVG_MAX_HEIGHT, maxHeight: '70vh' }}
        />
      </div>
    );
  return (
    <div className="bg-panel border border-bord rounded-xl p-3 flex justify-center">
      <img src={fileUrl} alt={doc.title} className="max-h-[70vh] max-w-full rounded-md" />
    </div>
  );
}

export function DocPreview({ doc, fileUrl }: { doc: Doc; fileUrl: string }) {
  if (doc.media_type.startsWith('image/')) return <ImagePreview doc={doc} fileUrl={fileUrl} />;
  if (doc.media_type === 'application/pdf')
    return (
      <iframe src={fileUrl} title={doc.title} className="w-full h-[75vh] rounded-xl border border-bord bg-panel" />
    );
  if (doc.media_type.startsWith('video/'))
    return <video src={fileUrl} controls className="w-full max-h-[70vh] rounded-xl border border-bord bg-panel" />;
  if (doc.media_type.startsWith('audio/'))
    return (
      <div className="bg-panel border border-bord rounded-xl p-3">
        <audio src={fileUrl} controls aria-label={doc.title} className="w-full" />
      </div>
    );
  if (isFontType(doc.media_type, doc.filename)) return <FontSample doc={doc} fileUrl={fileUrl} />;
  return (
    <div className="bg-panel border border-bord rounded-xl px-5 py-6 text-[13px] text-muted">
      No preview for this file type.{' '}
      <a className="text-accent underline" href={fileUrl} download={doc.filename}>
        Download {doc.filename}
      </a>
    </div>
  );
}
