import { GitBranch } from 'lucide-react';
import type { ProjectDetail } from '../../../api';
import { Field } from '../../../ui';
import type { NewTaskForm } from './useNewTaskForm';

// Repositories are Friday's concern, not a choice asked for up front: the chips are
// the only picker, off by default, and attaching one is an explicit override for
// someone who already knows where the work is. When nobody picks one, this says what
// happens instead, so nothing about starting the task is silent.

export function RepositoriesField({ project, form }: { project: ProjectDetail; form: NewTaskForm }) {
  const noneChosen = form.repoIds.length === 0;
  const defaultRepo = project.repos.find(r => r.id === project.project.default_repo_id) ?? null;

  return (
    <Field
      label="Repositories"
      hint={
        project.repos.length === 0
          ? 'No repositories in this project yet.'
          : 'Leave empty and Friday works out which repositories the task touches. Pick one only when you already know.'
      }
    >
      <div className="flex flex-wrap gap-1.5 pt-0.5">
        {project.repos.map(r => {
          const active = form.repoIds.includes(r.id);
          return (
            <button
              key={r.id}
              type="button"
              onClick={() => form.setRepoIds(ids => (active ? ids.filter(x => x !== r.id) : [...ids, r.id]))}
              className={`inline-flex items-center gap-1 px-2 h-7 rounded-md text-[12px] font-medium border transition-colors ${
                active ? 'bg-accent text-accent-fg border-accent' : 'bg-panel2 text-muted border-bord hover:text-ink'
              }`}
            >
              <GitBranch size={10} className="shrink-0" />
              {r.name}
            </button>
          );
        })}
      </div>
      {noneChosen && defaultRepo && (
        <div className="text-[12px] text-faint mt-1.5">
          Runs on {defaultRepo.name}, the project default, when the workflow needs a repository.
        </div>
      )}
      {noneChosen && !defaultRepo && project.repos.length > 1 && (
        <div className="text-[12px] text-faint mt-1.5">Friday decides in the first stage.</div>
      )}
    </Field>
  );
}
