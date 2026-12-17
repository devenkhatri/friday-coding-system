import { nonEmptyString, z } from '../../../validate.js';
import * as skills from '../../skills.js';
import { register } from '../registry.js';

export function registerSkillTools(): void {
  register({
    name: 'skills.load',
    description:
      'Read the full steps of one procedure Friday has learned, by its name as listed under "Procedures you know". Use it when a procedure fits the goal and you need its steps again.',
    risk: 'low',
    input: z.object({ name: nonEmptyString(120) }),
    run: ({ name }, job) => {
      const wanted = name.trim().toLowerCase();
      const exact = skills.list(job.userId).find(s => s.name.toLowerCase() === wanted);
      const found = exact ?? skills.match(job.userId, name, 1)[0];
      return Promise.resolve({ text: found ? found.body : `No skill named like "${name}".` });
    },
  });
}
