// The ticket being drafted on screen, if there is one.
//
// A draft is half in the browser and half on the server: the row the board shows
// belongs to the server, but the form open in front of the person holds whatever
// they have typed since it opened. So "discard this" and "create it" said out loud
// must go through the dialog itself rather than around it - close it and nothing is
// saved, press its Create and their edits go with the ticket.
//
// The dialog registers those two while it is open and clears them when it closes.
// One dialog is open at a time, so one slot is the whole registry; nothing here
// touches the DOM, and nothing but the dialog can drive it.

export interface DraftDialog {
  // The AI draft row this form was opened from; null when they started blank.
  draftId: number | null;
  close: () => void; // throw the form away, saving nothing
  create: () => void; // the same Create the person would press
}

let current: DraftDialog | null = null;

// Returns the unregister function, so a dialog that opened after this one cannot
// have its registration removed by an older one unmounting late.
export function registerDraftDialog(dialog: DraftDialog): () => void {
  current = dialog;
  return () => {
    if (current === dialog) current = null;
  };
}

export const openDraftDialog = (): DraftDialog | null => current;
