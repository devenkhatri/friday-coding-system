import { forwardRef, useCallback, useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Link, useParams } from 'react-router-dom';
import { BookOpen, FileText } from 'lucide-react';
import { Textarea } from '../ui';
import { useDocs } from './DocRef';
import type { Doc } from '../api';

// Typing `@` where an agent is addressed - a task, the whiteboard, chat, a
// workflow - opens the project's documents; picking one writes `@doc:<slug>` at
// the caret, which is what hands the file to the agent. A button offers the same
// list for anyone who does not know the gesture.
//
// The list is fetched the first time the menu opens, not when the field mounts,
// so a composer costs nothing until someone reaches for a document. The menu is
// rendered through a portal and positioned from the textarea, so it is never
// clipped by a modal or a scrolling panel.

interface Mention {
  // Where the reference will be written: the `@` the person typed, or the caret
  // when the button opened the list.
  start: number;
  query: string;
  // The button opened the list mid-word, so the token needs a space in front.
  lead: boolean;
}

// `@` at the start of the text or after whitespace, optionally already `@doc:`,
// followed by whatever has been typed of the name. An `@` inside a word (an
// email, an npm scope) never opens the list.
const TRIGGER = /(^|\s)@(?:doc:)?([a-z0-9-]*)$/i;
const MAX_ITEMS = 8;
const CLOSE_ON = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);

function rank(docs: Doc[], query: string): Doc[] {
  if (!query) return docs;
  const q = query.toLowerCase();
  const hit = (d: Doc) =>
    d.slug.includes(q) || d.title.toLowerCase().includes(q) || d.description.toLowerCase().includes(q);
  const lead = (d: Doc) => (d.slug.startsWith(q) || d.title.toLowerCase().startsWith(q) ? 0 : 1);
  return docs.filter(hit).sort((a, b) => lead(a) - lead(b));
}

export function useDocMention(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  value: string,
  onChange: (next: string) => void,
) {
  const { projectId } = useParams();
  const [mention, setMention] = useState<Mention | null>(null);
  const [active, setActive] = useState(0);
  const { data, isLoading } = useDocs(projectId, !!mention);
  const docs = data?.docs ?? [];
  const items = mention ? rank(docs, mention.query).slice(0, MAX_ITEMS) : [];

  // Re-read the text before the caret on every change: the list opens when it
  // ends in an `@`-word and closes the moment it no longer does.
  useEffect(() => {
    if (!projectId) return;
    const el = textareaRef.current;
    if (!el) return;
    const caret = el.selectionStart ?? value.length;
    const m = TRIGGER.exec(value.slice(0, caret));
    if (!m) {
      setMention(null);
      return;
    }
    setMention({ start: caret - m[0].length + m[1].length, query: m[2].toLowerCase(), lead: false });
    setActive(0);
  }, [value, projectId, textareaRef]);

  const close = useCallback(() => setMention(null), []);

  const openAll = useCallback(() => {
    if (!projectId) return;
    const el = textareaRef.current;
    const caret = el?.selectionStart ?? value.length;
    const before = value.slice(0, caret);
    setMention({ start: caret, query: '', lead: !!before && !/\s$/.test(before) });
    setActive(0);
    el?.focus();
  }, [projectId, textareaRef, value]);

  const insert = useCallback(
    (doc: Doc) => {
      const el = textareaRef.current;
      const caret = el?.selectionStart ?? value.length;
      const start = mention?.start ?? caret;
      const before = value.slice(0, start);
      const token = `${mention?.lead ? ' ' : ''}@doc:${doc.slug} `;
      onChange(before + token + value.slice(Math.max(caret, start)));
      setMention(null);
      const pos = before.length + token.length;
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(pos, pos);
      });
    },
    [mention, onChange, textareaRef, value],
  );

  // Returns true when the key was the menu's to handle, so the field's own Enter
  // (send) or Tab does not also fire.
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!mention) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      setMention(null);
      return true;
    }
    if (CLOSE_ON.has(e.key)) {
      setMention(null);
      return false;
    }
    if (!items.length) return false;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive(i => (i + 1) % items.length);
      return true;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(i => (i - 1 + items.length) % items.length);
      return true;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      insert(items[active] ?? items[0]);
      return true;
    }
    return false;
  };

  return {
    enabled: !!projectId,
    projectId,
    open: !!mention,
    items,
    active,
    setActive,
    loading: !!mention && isLoading,
    total: docs.length,
    insert,
    openAll,
    close,
    onKeyDown,
  };
}

export type DocMentionState = ReturnType<typeof useDocMention>;

// The list itself, anchored to the textarea: below it when there is room, above
// it otherwise (composers sit at the bottom of the screen).
export function DocMentionMenu({
  mention,
  anchor,
}: {
  mention: DocMentionState;
  anchor: RefObject<HTMLTextAreaElement | null>;
}) {
  if (!mention.open || !mention.enabled) return null;
  const rect = anchor.current?.getBoundingClientRect();
  const width = Math.min(380, Math.max(240, rect?.width ?? 320));
  const below = !rect || window.innerHeight - rect.bottom > 280;
  const style: React.CSSProperties = rect
    ? below
      ? { position: 'fixed', left: rect.left, top: rect.bottom + 4, width }
      : { position: 'fixed', left: rect.left, bottom: window.innerHeight - rect.top + 4, width }
    : { position: 'fixed', left: 0, top: 0, width };

  return createPortal(
    <div
      role="listbox"
      aria-label="Documents"
      style={style}
      className="z-50 bg-panel border border-bord rounded-xl shadow-[var(--shadow)] py-1 fade-in"
    >
      {mention.loading && <div className="px-3 py-2 text-[12px] text-faint">Loading documents...</div>}
      {!mention.loading && mention.total === 0 && (
        <div className="px-3 py-2 text-[12px] text-faint">
          No documents in this project yet. Add some on the{' '}
          <Link
            to={`/projects/${mention.projectId}/docs`}
            className="text-accent underline"
            onMouseDown={e => e.stopPropagation()}
          >
            Docs tab
          </Link>
          .
        </div>
      )}
      {!mention.loading && mention.total > 0 && mention.items.length === 0 && (
        <div className="px-3 py-2 text-[12px] text-faint">No document matches.</div>
      )}
      {mention.items.map((d, i) => (
        <button
          key={d.id}
          type="button"
          role="option"
          aria-selected={i === mention.active}
          // mousedown, not click: the textarea must keep focus, or its blur closes
          // the menu before the click lands.
          onMouseDown={e => {
            e.preventDefault();
            mention.insert(d);
          }}
          onMouseEnter={() => mention.setActive(i)}
          className={`flex items-start gap-2 w-full px-3 py-1.5 text-left transition-colors ${i === mention.active ? 'bg-accent-soft' : ''}`}
        >
          <FileText size={13} className={`mt-0.5 shrink-0 ${i === mention.active ? 'text-accent' : 'text-faint'}`} />
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline gap-2">
              <span
                className={`text-[12.5px] font-medium truncate ${i === mention.active ? 'text-accent' : 'text-ink'}`}
              >
                {d.title}
              </span>
              <span className="text-[11px] text-faint font-mono shrink-0">@doc:{d.slug}</span>
            </span>
            {d.description && <span className="block text-[11.5px] text-muted truncate">{d.description}</span>}
          </span>
        </button>
      ))}
    </div>,
    document.body,
  );
}

// The button form of the gesture. mousedown so the textarea keeps focus and the
// caret stays where the reference will go.
export function DocMentionButton({
  mention,
  className = '',
  label = 'Docs',
}: {
  mention: DocMentionState;
  className?: string;
  label?: string | null;
}) {
  if (!mention.enabled) return null;
  return (
    <button
      type="button"
      onMouseDown={e => {
        e.preventDefault();
        if (mention.open) {
          mention.close();
        } else {
          mention.openAll();
        }
      }}
      title="Insert a document reference"
      aria-label="Insert a document reference"
      aria-expanded={mention.open}
      className={`inline-flex items-center gap-1.5 text-[11.5px] text-faint hover:text-accent transition-colors ${className}`}
    >
      <BookOpen size={12} /> {label}
    </button>
  );
}

export interface MentionTextareaProps extends Omit<
  React.TextareaHTMLAttributes<HTMLTextAreaElement>,
  'value' | 'onChange'
> {
  value: string;
  onValueChange: (next: string) => void;
  // Carries layout classes (flex-1) that the textarea used to carry itself.
  wrapperClassName?: string;
  // The corner button; off where the surrounding row already offers one.
  button?: boolean;
}

// A Textarea that opens the documents list on `@`: a page opts a field in by
// swapping the component and passing onValueChange instead of onChange.
export const MentionTextarea = forwardRef<HTMLTextAreaElement, MentionTextareaProps>(
  (
    { value, onValueChange, onKeyDown, onBlur, wrapperClassName = 'relative', button = true, className = '', ...rest },
    ref,
  ) => {
    const inner = useRef<HTMLTextAreaElement | null>(null);
    const setRef = (el: HTMLTextAreaElement | null) => {
      inner.current = el;
      if (typeof ref === 'function') ref(el);
      else if (ref) ref.current = el;
    };
    const mention = useDocMention(inner, value, onValueChange);
    const showButton = button && mention.enabled;
    return (
      <div className={wrapperClassName}>
        <Textarea
          ref={setRef}
          value={value}
          onChange={e => onValueChange(e.target.value)}
          onKeyDown={e => {
            if (mention.onKeyDown(e)) return;
            onKeyDown?.(e);
          }}
          onBlur={e => {
            mention.close();
            onBlur?.(e);
          }}
          className={`${showButton ? 'pr-9' : ''} ${className}`}
          {...rest}
        />
        {showButton && <DocMentionButton mention={mention} label={null} className="absolute top-2 right-2.5 p-0.5" />}
        <DocMentionMenu mention={mention} anchor={inner} />
      </div>
    );
  },
);
MentionTextarea.displayName = 'MentionTextarea';
