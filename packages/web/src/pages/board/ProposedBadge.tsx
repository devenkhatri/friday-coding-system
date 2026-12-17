import { Lightbulb } from 'lucide-react';
import { Badge } from '../../ui';

// docs/autopilot-plan.md, Chunk E2: the toolbar's count of tasks a stage proposed
// that are still waiting for a person, next to the "to review" count. Nothing
// when nothing waits; the proposals themselves are on each feature's page.
export function ProposedBadge({ count }: { count: number | undefined }) {
  if (!count || count <= 0) return null;
  return (
    <Badge color="var(--accent)" soft title="Tasks a stage proposed, waiting on a feature's page">
      <Lightbulb size={10} /> {count} proposed
    </Badge>
  );
}
