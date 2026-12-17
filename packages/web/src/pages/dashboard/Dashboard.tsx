import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Spinner } from '../../ui';
import { useUser } from '../../App';
import { useDashboardData, NewProjectModal } from '../../layout/AppShell';
import { Header } from './Header';
import { HealthBanner } from './HealthBanner';
import { NeedsYou } from './NeedsYou';
import { StatTiles } from './StatTiles';
import { LiveRuns } from './LiveRuns';
import { ProjectCards } from './ProjectCards';
import { ActivityFeed } from './ActivityFeed';

// Friday's landing page, composed from one request.
//
// The order is what a person needs in the order they need it: what is broken, what
// is waiting on them, the shape of the day, what is moving right now, and only then
// the projects and the log. Every section renders nothing when it has nothing, so a
// quiet instance is a short page rather than a wall of zeroes.
//
// Nothing here polls. `['dashboard']` is refetched by the live event stream
// (live.ts), and the only two exceptions are deliberate: the spend tile's own
// /api/usage query, because spend emits no events, and LiveRuns' elapsed clock.

export default function Dashboard() {
  const user = useUser();
  const { data, isLoading } = useDashboardData();
  const navigate = useNavigate();
  const [newOpen, setNewOpen] = useState(false);

  if (isLoading || !data)
    return (
      <div className="flex-1 flex items-center justify-center">
        <Spinner />
      </div>
    );

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="max-w-[1200px] mx-auto px-6 py-8">
        <Header name={user.name} data={data} />
        <HealthBanner health={data.health} />
        <NeedsYou data={data} />
        <StatTiles data={data} />
        <LiveRuns runs={data.running} />

        <div className="flex gap-6 items-start max-lg:flex-col">
          <ProjectCards projects={data.projects} onNewProject={() => setNewOpen(true)} />
          <ActivityFeed activity={data.activity} />
        </div>

        <NewProjectModal
          open={newOpen}
          onClose={() => setNewOpen(false)}
          onCreated={id => navigate(`/projects/${id}/board`)}
        />
      </div>
    </div>
  );
}
