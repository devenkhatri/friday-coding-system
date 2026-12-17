// The one box at the bottom of the page (docs/task-page-plan.md, "The box").
//
// A card that wants words rather than a click - "Change something" on the plan,
// "answer in your own words" on a question - sends the reader to that box rather
// than growing a second input of its own. The shell marks it with
// `data-task-box` (see TaskModal.tsx), so this is the only thing a card needs to
// know about it: not which composer is mounted, only where it is.

export function focusBox(): void {
  const field = document.querySelector<HTMLTextAreaElement>('[data-task-box] textarea');
  if (!field) return;
  field.focus();
  field.scrollIntoView({ block: 'nearest' });
}
