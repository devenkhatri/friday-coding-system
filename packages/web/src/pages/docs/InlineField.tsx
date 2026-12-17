import { useEffect, useLayoutEffect, useRef, useState } from 'react';

// A one-line field that saves itself when the person leaves it or presses Enter.
// It is a textarea that grows to fit, so a placeholder or a long value wraps at
// a phone's width instead of being cut off mid-word; Enter still commits rather
// than adding a line, and a pasted newline is flattened to a space.
export function InlineField({
  value,
  onSave,
  placeholder,
  className = '',
  ariaLabel,
}: {
  value: string;
  onSave: (v: string) => Promise<void>;
  placeholder: string;
  className?: string;
  ariaLabel: string;
}) {
  const [text, setText] = useState(value);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    setText(value);
  }, [value]);

  const fit = () => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`;
  };
  useLayoutEffect(fit, [text, placeholder]);
  useEffect(() => {
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, []);

  const commit = async () => {
    if (text.trim() === value) {
      setText(value);
      return;
    }
    await onSave(text.trim());
  };
  return (
    <textarea
      ref={ref}
      rows={1}
      value={text}
      onChange={e => setText(e.target.value.replace(/\s*\n\s*/g, ' '))}
      onBlur={() => void commit()}
      onKeyDown={e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          (e.target as HTMLTextAreaElement).blur();
        }
        if (e.key === 'Escape') setText(value);
      }}
      placeholder={placeholder}
      aria-label={ariaLabel}
      className={`block w-full resize-none overflow-hidden bg-transparent border border-transparent rounded-md -mx-1.5 px-1.5 hover:border-bord focus:border-accent focus:bg-bg outline-none transition-colors ${className}`}
    />
  );
}
