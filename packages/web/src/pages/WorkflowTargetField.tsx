import { type WorkflowTarget } from '../api';
import { Field, Select } from '../ui';

// What a workflow's runs work on (docs/video-plan.md, Sub-project 2): code in
// the project's repositories, or a video rendered in its hidden video
// workspace. Kept out of WorkflowEditor.tsx, which is past the file size rule.
// A builtin's target is part of what the builtin is, so it reads as a line;
// a custom workflow can choose.

const TARGET_LABEL: Record<WorkflowTarget, string> = {
  code: 'Code in the project repositories',
  video: "A video, in the project's video workspace",
};

export function WorkflowTargetField({
  value,
  builtin,
  onChange,
}: {
  // Absent reads as 'code', the same default the schema gives an unset workflow.
  value: WorkflowTarget | undefined;
  builtin: boolean;
  onChange: (target: WorkflowTarget | undefined) => void;
}) {
  const target = value ?? 'code';
  if (builtin) {
    return (
      <div aria-label="Works on">
        <div className="text-[11.5px] font-medium text-muted mb-1.5 uppercase tracking-wide">Works on</div>
        <div className="text-[12.5px] text-ink">{TARGET_LABEL[target]}</div>
      </div>
    );
  }
  return (
    <Field label="Works on">
      <Select
        className="w-full"
        value={target}
        // Only 'video' is ever written, so a code workflow's YAML stays as it was.
        onChange={e => onChange(e.target.value === 'video' ? 'video' : undefined)}
        aria-label="Works on"
      >
        {(['code', 'video'] as const).map(t => (
          <option key={t} value={t}>
            {TARGET_LABEL[t]}
          </option>
        ))}
      </Select>
    </Field>
  );
}
