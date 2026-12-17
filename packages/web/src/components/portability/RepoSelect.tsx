import { Field, Select } from '../../ui';
import type { Repo } from '../../api';

// One "which repo here" choice, shared by every hinted repo and by the
// fallback shown when the export named none - a select of this project's
// repos plus "No repository", under a label and hint that say why it is asked.
export function RepoSelect({
  label,
  hint,
  value,
  repos,
  onChange,
}: {
  label: string;
  hint: string;
  value: string;
  repos: Repo[];
  onChange: (v: string) => void;
}) {
  return (
    <Field label={label} hint={hint}>
      <Select className="w-full" value={value} onChange={e => onChange(e.target.value)}>
        <option value="">No repository</option>
        {repos.map(r => (
          <option key={r.id} value={r.id}>
            {r.name}
          </option>
        ))}
      </Select>
    </Field>
  );
}
