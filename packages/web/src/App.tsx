import { createContext, useContext, useEffect } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type SseMessage, type User } from './api';
import { emitLive, invalidateForState } from './live';
import { Spinner } from './ui';
import { AppShell } from './layout/AppShell';
import { ProjectShell } from './layout/ProjectShell';
import Login from './pages/Login';
import Setup from './pages/Setup';
import MachineSetup from './pages/MachineSetup';
import InviteAccept from './pages/InviteAccept';
import Dashboard from './pages/Dashboard';
import Assistant from './pages/Assistant';
import Board from './pages/Board';
import Chat from './pages/Chat';
import PlanMode from './pages/PlanMode';
import Workflows from './pages/Workflows';
import WorkflowEditor from './pages/WorkflowEditor';
import WorkflowNew from './pages/WorkflowNew';
import Memory from './pages/Memory';
import Docs from './pages/Docs';
import Videos from './pages/Videos';
import ProjectSettings from './pages/ProjectSettings';
import Marketplace from './pages/Marketplace';
import SystemSettings from './pages/SystemSettings';
import { AssistantProvider } from './assistant/AssistantProvider';

interface Bootstrap {
  needsSetup: boolean;
  user: User | null;
  googleEnabled: boolean;
}

const UserCtx = createContext<User>(null as unknown as User);
export const useUser = () => useContext(UserCtx);

// The one connection to the server's event stream. A `state` event refetches what its
// scope covers (see live.ts); everything else is handed to whichever components are
// watching that event type.
function isSseMessage(value: unknown): value is SseMessage {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}

function LiveUpdates() {
  const qc = useQueryClient();
  useEffect(() => {
    const es = new EventSource('/api/events');
    es.onmessage = m => {
      let data: unknown;
      try {
        data = JSON.parse(m.data as string) as unknown;
      } catch {
        return;
      }
      if (!isSseMessage(data)) return;
      if (data.type === 'state') invalidateForState(qc, data.scope);
      else emitLive(data);
    };
    return () => es.close();
  }, [qc]);
  return null;
}

export default function App() {
  const { data: boot, isLoading } = useQuery<Bootstrap>({
    queryKey: ['bootstrap'],
    queryFn: () => api.get<Bootstrap>('/api/auth/bootstrap'),
    staleTime: Infinity,
  });

  if (isLoading || !boot) {
    return (
      <div className="h-full flex items-center justify-center">
        <Spinner />
      </div>
    );
  }
  if (boot.needsSetup) return <Setup />;
  if (!boot.user) {
    return (
      <Routes>
        <Route path="/invite/:token" element={<InviteAccept />} />
        <Route path="*" element={<Login googleEnabled={boot.googleEnabled} />} />
      </Routes>
    );
  }

  return (
    <UserCtx.Provider value={boot.user}>
      <LiveUpdates />
      <AssistantProvider>
        <Routes>
          <Route path="/setup" element={<MachineSetup />} />
          <Route element={<AppShell />}>
            <Route path="/" element={<Dashboard />} />
            {/* The corner orb's conversation, with the whole window to itself. */}
            <Route path="/assistant" element={<Assistant />} />
            <Route path="/marketplace" element={<Marketplace />} />
            {/* /settings itself redirects: the page picks the first tab this
                person can open (Health for an admin, Personal for a member). */}
            <Route path="/settings" element={<SystemSettings />} />
            <Route path="/settings/:tab" element={<SystemSettings />} />
            <Route path="/projects/:projectId" element={<ProjectShell />}>
              <Route index element={<Navigate to="board" replace />} />
              <Route path="board" element={<Board />} />
              <Route path="chat" element={<Chat />} />
              <Route path="plan" element={<PlanMode />} />
              <Route path="workflows" element={<Workflows />} />
              <Route path="workflows/new" element={<WorkflowNew />} />
              <Route path="workflows/new/edit" element={<WorkflowEditor />} />
              <Route path="workflows/:workflowId" element={<WorkflowEditor />} />
              <Route path="videos" element={<Videos />} />
              <Route path="docs" element={<Docs />} />
              <Route path="docs/:slug" element={<Docs />} />
              <Route path="memory" element={<Memory />} />
              <Route path="settings" element={<Navigate to="general" replace />} />
              <Route path="settings/:tab" element={<ProjectSettings />} />
            </Route>
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </AssistantProvider>
    </UserCtx.Provider>
  );
}
