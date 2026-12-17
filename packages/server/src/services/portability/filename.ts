// The filename a download is saved under: readable and stable, so a folder of
// exports stays sorted by what they are rather than by an opaque id.

export function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'export'
  );
}

export function taskFilename(title: string): string {
  return `${slugify(title)}.friday-task.json`;
}

export function projectFilename(name: string): string {
  return `${slugify(name)}.friday-project.json`;
}
