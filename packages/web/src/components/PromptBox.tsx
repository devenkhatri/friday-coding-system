import { useLayoutEffect, useRef, useState } from 'react';
import { Paperclip } from 'lucide-react';
import { Spinner } from '../ui';
import { ATTACHMENT_ACCEPT, AttachmentThumbs, useAttachmentUploads, type Target } from './Attachments';
import { DocMentionButton, DocMentionMenu, useDocMention } from './DocMention';

// The multiline, attach-anywhere text box used by Quick change and both New
// task modes - the same interaction the Claude Code VS Code extension's chat
// input uses: it grows with the text instead of scrolling a fixed box, Enter
// sends while Shift+Enter writes a newline (only when a submit handler is
// given - the New task fields are multi-field forms with their own explicit
// submit button, so Enter there just writes a newline like any textarea),
// and a screenshot or file can be pasted or dropped straight in rather than
// requiring a separate upload control.

export interface PromptBoxProps {
  value: string;
  onChange: (value: string) => void;
  target: Target;
  placeholder?: string;
  onSubmit?: (value: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
  minRows?: number;
  maxRows?: number;
  id?: string;
  ariaLabel?: string;
  attachLabel?: string;
  className?: string;
  textareaClassName?: string;
  // Swaps the textarea for a read-only view (e.g. a Markdown preview) while
  // keeping the attach row mounted, so attached files stay visible and the
  // upload state doesn't reset when a caller toggles raw/preview.
  preview?: React.ReactNode;
  // For a box that keeps sending message after message against the same owner:
  // the attach row then shows only what is queued for the next one, and a file
  // drops out of it once it has gone out. Off by default, because a box that
  // sends once (New task, Quick change) is also the owner's whole file list.
  pendingOnly?: boolean;
}

export function PromptBox({
  value,
  onChange,
  target,
  placeholder,
  onSubmit,
  disabled = false,
  autoFocus = false,
  minRows = 1,
  maxRows = 10,
  id,
  ariaLabel,
  attachLabel = 'Attach',
  className = '',
  textareaClassName = '',
  preview,
  pendingOnly = false,
}: PromptBoxProps) {
  const { items, busy, upload, remove } = useAttachmentUploads(target, { pendingOnly });
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  // `@` opens the project's documents; a pick writes @doc:<slug> into the text.
  const mention = useDocMention(textareaRef, value, onChange);

  // Auto-grow: reset to content height on every change, clamped to the
  // min/max row range, so the box never scrolls internally until maxRows.
  // `preview` swaps the textarea out for a read-only view (e.g. Markdown
  // preview) and back, remounting it with a blank inline height each time -
  // keying on it too makes returning from preview re-measure instead of
  // sitting at minRows until the next keystroke.
  const hasPreview = Boolean(preview);
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const styles = window.getComputedStyle(el);
    const lineHeight = parseFloat(styles.lineHeight) || 18;
    const paddingY = parseFloat(styles.paddingTop) + parseFloat(styles.paddingBottom);
    const minHeight = lineHeight * minRows + paddingY;
    const maxHeight = lineHeight * maxRows + paddingY;
    el.style.height = 'auto';
    const next = Math.min(Math.max(el.scrollHeight, minHeight), maxHeight);
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > maxHeight ? 'auto' : 'hidden';
  }, [value, minRows, maxRows, hasPreview]);

  useLayoutEffect(() => {
    if (autoFocus) textareaRef.current?.focus();
  }, [autoFocus]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // The documents list owns the arrow keys and Enter while it is open.
    if (mention.onKeyDown(e)) return;
    if (!onSubmit) return;
    // isComposing: an IME candidate is still open, so this Enter is choosing a
    // character, not sending the message.
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      const text = value.trim();
      if (text) onSubmit(text);
    }
  };

  // Pasting a screenshot straight into the box is the whole point.
  const onPaste = (e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData.files);
    if (files.length) {
      e.preventDefault();
      void upload(files);
    }
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setOver(false);
    if (e.dataTransfer.files.length) void upload(e.dataTransfer.files);
  };

  return (
    <div
      onDragOver={e => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setOver(true);
        }
      }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
      className={`rounded-lg border transition-colors bg-bg focus-within:border-accent ${over ? 'border-accent bg-accent-soft' : 'border-bord2'} ${className}`}
    >
      {preview ?? (
        <textarea
          ref={textareaRef}
          id={id}
          aria-label={ariaLabel}
          rows={minRows}
          value={value}
          onChange={e => onChange(e.target.value)}
          onKeyDown={onKeyDown}
          onBlur={mention.close}
          onPaste={onPaste}
          placeholder={placeholder}
          disabled={disabled}
          className={`w-full px-3 py-2 bg-transparent text-[13px] placeholder:text-faint resize-none outline-none! ${textareaClassName}`}
        />
      )}
      <div className="flex items-center gap-2 flex-wrap px-3 pb-2">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          accept={ATTACHMENT_ACCEPT}
          onChange={e => {
            if (e.target.files) void upload(e.target.files);
            e.target.value = '';
          }}
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          className="inline-flex items-center gap-1.5 text-[11.5px] text-faint hover:text-accent transition-colors"
        >
          <Paperclip size={12} /> {attachLabel}
        </button>
        <DocMentionButton mention={mention} />
        {busy > 0 && <Spinner />}
      </div>
      <DocMentionMenu mention={mention} anchor={textareaRef} />
      {items.length > 0 && (
        <div className="px-3 pb-2.5">
          <AttachmentThumbs items={items} onRemove={id => void remove(id)} />
        </div>
      )}
    </div>
  );
}
