import { useEffect, useState } from 'react';
import { continueRender, delayRender, staticFile } from 'remotion';

// A video's width over height, read from its metadata in the browser, so a
// framed recording can be sized to its own shape instead of letterboxed. A
// file the browser cannot read metadata from (a codec it does not play) gives
// null, and the caller falls back to filling its box.
export function useMediaAspect(file: string): number | null {
  const [aspect, setAspect] = useState<number | null>(null);
  const [handle] = useState(() => delayRender(`Reading the size of ${file}`, { timeoutInMilliseconds: 30000 }));
  useEffect(() => {
    const video = document.createElement('video');
    let done = false;
    const finish = (value: number | null) => {
      if (done) return;
      done = true;
      setAspect(value);
      video.removeAttribute('src');
      video.load();
      continueRender(handle);
    };
    video.preload = 'metadata';
    video.muted = true;
    video.onloadedmetadata = () =>
      finish(video.videoWidth > 0 && video.videoHeight > 0 ? video.videoWidth / video.videoHeight : null);
    video.onerror = () => finish(null);
    const timer = setTimeout(() => finish(null), 10000);
    video.src = staticFile(file);
    return () => clearTimeout(timer);
  }, [file, handle]);
  return aspect;
}
