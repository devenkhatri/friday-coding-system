import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link2, Trash2, UsersRound } from 'lucide-react';
import { api, type User } from '../../api';
import { Avatar, Badge, Button, Select, toastError, useToast } from '../../ui';
import { Section } from '../../components/settings/SettingsShell';
import { useUser } from '../../App';

const ROLES: User['role'][] = ['owner', 'admin', 'member'];

// Everyone with an account on this instance, and the invite links that add more.
// Both halves take effect the moment they are used, so this tab has nothing to
// save: no unsaved-changes bar belongs here.
export default function People() {
  const me = useUser();
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(0);
  const [inviteRole, setInviteRole] = useState('member');
  const [inviteUrl, setInviteUrl] = useState('');

  const { data: users } = useQuery<User[]>({ queryKey: ['users'], queryFn: () => api.get('/api/users') });
  const iAmOwner = me.role === 'owner';

  const changeRole = async (u: User, role: string) => {
    if (role === u.role) return;
    setBusy(u.id);
    try {
      await api.put(`/api/users/${u.id}/role`, { role });
      await qc.invalidateQueries({ queryKey: ['users'] });
      toast(`${u.name} is now ${role}`);
    } catch (err) {
      // The server is what refuses demoting the last owner, so its wording is
      // what the person should read.
      toastError(err);
    } finally {
      setBusy(0);
    }
  };

  const remove = async (u: User) => {
    if (!confirm(`Remove ${u.name}? Their account and everything signed in as it are gone.`)) return;
    setBusy(u.id);
    try {
      await api.del(`/api/users/${u.id}`);
      await qc.invalidateQueries({ queryKey: ['users'] });
      toast(`${u.name} removed`);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(0);
    }
  };

  const createInvite = async () => {
    try {
      const r = await api.post<{ url: string }>('/api/auth/invites', { role: inviteRole });
      const url = `${location.origin}${r.url}`;
      setInviteUrl(url);
      try {
        await navigator.clipboard.writeText(url);
        toast('Invite link copied');
      } catch {
        /* clipboard unavailable */
      }
    } catch (err) {
      toastError(err);
    }
  };

  return (
    <>
      <Section
        icon={<UsersRound size={15} className="text-accent" />}
        title="Users"
        sub="Everyone with an account on this Friday instance. An owner can hand out and take back any role, including another owner's; an admin can only move people between admin and member. The last owner cannot be demoted or removed."
      >
        <div className="space-y-2">
          {(users ?? []).map(u => {
            const mine = u.id === me.id;
            // An admin may not touch an owner's row, so that row shows the role it
            // has and says why it will not move.
            const locked = !iAmOwner && u.role === 'owner';
            const options = iAmOwner ? ROLES : locked ? (['owner'] as User['role'][]) : ROLES.slice(1);
            return (
              <div key={u.id} className="flex items-center gap-3 bg-panel2 border border-bord rounded-lg px-3.5 h-11">
                <Avatar name={u.name} color={u.avatar_color} size={24} />
                <span className="text-[13px] font-medium">{u.name}</span>
                <span className="text-[12px] text-faint flex-1 min-w-0 truncate">{u.email}</span>
                {mine ? (
                  <Badge color={u.role === 'owner' ? 'var(--accent)' : undefined} soft={u.role === 'owner'}>
                    {u.role} · you
                  </Badge>
                ) : (
                  <>
                    {/* The Select passes only value, disabled and aria-label
                        through, so the reason a locked row will not move hangs
                        on a wrapper the pointer can find. */}
                    <span
                      className="inline-flex"
                      title={locked ? "Only an owner can change an owner's role" : undefined}
                    >
                      <Select
                        aria-label={`Role for ${u.name}`}
                        value={u.role}
                        disabled={locked || busy === u.id}
                        className="w-28"
                        onChange={e => void changeRole(u, e.target.value)}
                      >
                        {options.map(r => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </Select>
                    </span>
                    <button
                      onClick={() => void remove(u)}
                      disabled={locked || busy === u.id}
                      title={locked ? 'Only an owner can remove an owner' : `Remove ${u.name}`}
                      aria-label={`Remove ${u.name}`}
                      className="text-faint hover:text-danger transition-colors disabled:opacity-40"
                    >
                      <Trash2 size={14} />
                    </button>
                  </>
                )}
              </div>
            );
          })}
          {users && users.length === 0 && <div className="text-[13px] text-faint">No accounts yet.</div>}
        </div>
      </Section>

      <Section
        icon={<Link2 size={15} className="text-accent" />}
        title="Invite links"
        sub="A single-use link that creates an account with the role you pick. Anyone holding the link can use it, so send it the way you would send a password."
      >
        <div className="flex gap-2 items-center">
          <Select aria-label="Invite role" value={inviteRole} onChange={e => setInviteRole(e.target.value)}>
            <option value="member">member</option>
            <option value="admin">admin</option>
          </Select>
          <Button onClick={() => void createInvite()}>
            <Link2 size={13} /> Create invite link
          </Button>
        </div>
        {inviteUrl && (
          <div className="text-[12px] text-muted mt-2 break-all font-mono bg-panel2 border border-bord rounded-lg px-3 py-2">
            {inviteUrl}
          </div>
        )}
      </Section>
    </>
  );
}
