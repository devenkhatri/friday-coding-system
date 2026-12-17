import { useEffect, useState, type CSSProperties } from 'react';
import { cancelRender, continueRender, delayRender, Img, staticFile } from 'remotion';

// An image from public/: a raster file through <Img>, an SVG inlined so a logo
// drawn in currentColor takes the colour it is given (an SVG in an <img> would
// draw currentColor as black whatever the background).

export const isSvg = (file: string) => /\.svg$/i.test(file);

let inlined = 0;

// Two inlined SVGs that both define id="orb" would share whichever came first,
// so every id is prefixed per instance and its url(#id) and href="#id" follow.
function scopeIds(root: Element): void {
  const prefix = `k${++inlined}-`;
  const ids = new Set<string>();
  root.querySelectorAll('[id]').forEach(el => {
    ids.add(el.id);
    el.id = prefix + el.id;
  });
  if (ids.size === 0) return;
  const rewrite = (value: string) =>
    value.replace(/url\(\s*#([^)\s]+)\s*\)/g, (whole, id: string) => (ids.has(id) ? `url(#${prefix}${id})` : whole));
  [root, ...root.querySelectorAll('*')].forEach(el => {
    for (const attr of [...el.attributes]) {
      if ((attr.name === 'href' || attr.name === 'xlink:href') && ids.has(attr.value.slice(1))) {
        el.setAttribute(attr.name, `#${prefix}${attr.value.slice(1)}`);
      } else if (attr.value.includes('url(')) {
        el.setAttribute(attr.name, rewrite(attr.value));
      }
    }
  });
  root.querySelectorAll('style').forEach(s => {
    s.textContent = rewrite(s.textContent ?? '');
  });
}

// Scripts and event handlers are dropped, ids are scoped, and the root is sized to its box.
function prepareSvg(source: string, file: string): string {
  const doc = new DOMParser().parseFromString(source, 'image/svg+xml');
  const root = doc.documentElement;
  if (root.nodeName !== 'svg') throw new Error(`${file} is not an SVG document`);
  doc.querySelectorAll('script, foreignObject').forEach(n => n.remove());
  doc.querySelectorAll('*').forEach(el => {
    for (const attr of [...el.attributes]) if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
  });
  scopeIds(root);
  if (!root.getAttribute('viewBox')) {
    const w = parseFloat(root.getAttribute('width') ?? '');
    const h = parseFloat(root.getAttribute('height') ?? '');
    if (w > 0 && h > 0) root.setAttribute('viewBox', `0 0 ${w} ${h}`);
  }
  root.setAttribute('width', '100%');
  root.setAttribute('height', '100%');
  return new XMLSerializer().serializeToString(root);
}

function InlineSvg({ file, colour, style }: { file: string; colour: string; style?: CSSProperties }) {
  const [markup, setMarkup] = useState<string | null>(null);
  const [handle] = useState(() => delayRender(`Loading ${file}`));
  useEffect(() => {
    fetch(staticFile(file))
      .then(res => {
        if (!res.ok) throw new Error(`${file} could not be read (${res.status})`);
        return res.text();
      })
      .then(text => {
        setMarkup(prepareSvg(text, file));
        continueRender(handle);
      })
      .catch((err: unknown) => cancelRender(err instanceof Error ? err : new Error(String(err))));
  }, [file, handle]);
  return <div style={{ color: colour, ...style }} dangerouslySetInnerHTML={markup ? { __html: markup } : undefined} />;
}

export function KitImage({
  file,
  colour,
  fit = 'contain',
  style,
}: {
  file: string;
  /** What currentColor means inside an SVG. */
  colour: string;
  fit?: 'contain' | 'cover';
  style?: CSSProperties;
}) {
  if (isSvg(file)) return <InlineSvg file={file} colour={colour} style={style} />;
  return <Img src={staticFile(file)} style={{ objectFit: fit, ...style }} />;
}
