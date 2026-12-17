import { useState } from 'react';
import { useOutletContext, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Link2, Plus, Tags, Trash2, UsersRound } from 'lucide-react';
import { api, LABEL_COLORS, type ProjectDetail, type User } from '../../api';
import { Avatar, Badge, Button, Input, Select, useToast } from '../../ui';
import { Section } from '../../components/settings/SettingsShell';
import { useUser } from '../../App';
import { useProjectAct } from './useProjectAct';

export default function PeopleTab() {
  const { projectId } = useParams();
  const project = useOutletContext<ProjectDetail>();
  const user = useUser();
  const toast = useToast();
  const act = useProjectAct();
  const isAdmin = project.project.role === 'admin';
  const isInstanceAdmin = user.role === 'owner' || user.role === 'admin';

  const [labelName, setLabelName] = useState('');
  const [labelColor, setLabelColor] = useState(LABEL_COLORS[0]);
  const [memberId, setMemberId] = useState('');
  const [inviteUrl, setInviteUrl] = useState('');

  const { data: allUsers } = useQuery<User[]>({
    queryKey: ['users'],
    queryFn: () => api.get('/api/users'),
  });
  const nonMembers = (allUsers ?? []).filter(u => !project.members.some(m => m.id === u.id));

  return (
    <>
      <Section id="people" icon={<UsersRound size={15} className="text-accent" />} title="Members">
        <div className="space-y-2 mb-4">
          {project.members.map(m => (
            <div key={m.id} className="flex items-center gap-3 bg-panel2 border border-bord rounded-lg px-3.5 h-11">
              <Avatar name={m.name} color={m.avatar_color} size={24} />
              <span className="text-[13px] font-medium">{m.name}</span>
              <span className="text-[12px] text-faint flex-1">{m.email}</span>
              <Badge>{m.project_role}</Badge>
              {isAdmin && m.id !== user.id && (
                <button
                  onClick={() =>
                    void act(() => api.del(`/api/projects/${projectId}/members/${m.id}`), 'Member removed')
                  }
                  className="text-faint hover:text-danger transition-colors"
                >
                  <Trash2 size={14} />
                </button>
              )}
            </div>
          ))}
        </div>
        {isAdmin && (
          <div className="space-y-3">
            {nonMembers.length > 0 && (
              <div className="flex gap-2">
                <Select className="flex-1" value={memberId} onChange={e => setMemberId(e.target.value)}>
                  <option value="">Add an existing user...</option>
                  {nonMembers.map(u => (
                    <option key={u.id} value={u.id}>
                      {u.name} ({u.email})
                    </option>
                  ))}
                </Select>
                <Button
                  disabled={!memberId}
                  onClick={() =>
                    void act(async () => {
                      await api.post(`/api/projects/${projectId}/members`, { user_id: Number(memberId) });
                      setMemberId('');
                    }, 'Member added')
                  }
                >
                  <Plus size={13} /> Add
                </Button>
              </div>
            )}
            {isInstanceAdmin && (
              <div>
                <Button
                  onClick={() =>
                    void act(async () => {
                      const r = await api.post<{ url: string }>('/api/auth/invites', {
                        role: 'member',
                        project_id: Number(projectId),
                      });
                      const url = `${location.origin}${r.url}`;
                      setInviteUrl(url);
                      try {
                        await navigator.clipboard.writeText(url);
                        toast('Invite link copied to clipboard');
                      } catch {
                        /* clipboard unavailable */
                      }
                    })
                  }
                >
                  <Link2 size={13} /> Create invite link
                </Button>
                {inviteUrl && (
                  <div className="text-[12px] text-muted mt-2 break-all font-mono bg-panel2 border border-bord rounded-lg px-3 py-2">
                    {inviteUrl}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </Section>

      <Section icon={<Tags size={15} className="text-accent" />} title="Labels">
        <div className="flex flex-wrap gap-2 mb-4">
          {project.labels.map(l => (
            <span key={l.id} className="inline-flex items-center gap-1">
              <Badge color={l.color} soft>
                {l.name}
              </Badge>
              <button
                onClick={() => void act(() => api.del(`/api/projects/${projectId}/labels/${l.id}`))}
                className="text-faint hover:text-danger transition-colors"
              >
                <Trash2 size={12} />
              </button>
            </span>
          ))}
          {project.labels.length === 0 && <span className="text-[13px] text-faint">No labels yet.</span>}
        </div>
        <div className="flex gap-2 items-center">
          <Input
            value={labelName}
            onChange={e => setLabelName(e.target.value)}
            placeholder="Label name"
            className="max-w-[200px]"
          />
          <div className="flex gap-1">
            {LABEL_COLORS.map(c => (
              <button
                key={c}
                onClick={() => setLabelColor(c)}
                className={`w-6 h-6 rounded-full border-2 transition-transform ${labelColor === c ? 'border-ink scale-110' : 'border-transparent'}`}
                style={{ backgroundColor: c }}
              />
            ))}
          </div>
          <Button
            disabled={!labelName.trim()}
            onClick={() =>
              void act(async () => {
                await api.post(`/api/projects/${projectId}/labels`, { name: labelName, color: labelColor });
                setLabelName('');
              }, 'Label created')
            }
          >
            <Plus size={13} /> Add
          </Button>
        </div>
      </Section>
    </>
  );
}
