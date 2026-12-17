import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { Button, Input, Field, Spinner } from '../ui';
import { AuthCard } from './Login';

export default function InviteAccept() {
  const { token } = useParams();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const { data: invite, error: inviteError } = useQuery<{ role: string; project: string | null }>({
    queryKey: ['invite', token],
    queryFn: () => api.get(`/api/auth/invites/${token}`),
    retry: false,
  });

  if (inviteError) {
    return (
      <AuthCard title="Invalid invite" subtitle="This invite link is invalid or has expired.">
        <div />
      </AuthCard>
    );
  }
  if (!invite)
    return (
      <div className="h-full flex items-center justify-center">
        <Spinner />
      </div>
    );

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.post(`/api/auth/invites/${token}/accept`, { name, email, password });
      location.href = '/';
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
      setBusy(false);
    }
  };

  return (
    <AuthCard
      title="Join this workspace"
      subtitle={
        invite.project ? `You were invited to the "${invite.project}" project` : `You were invited as ${invite.role}`
      }
    >
      <form onSubmit={e => void submit(e)} className="space-y-3.5">
        <Field label="Your name">
          <Input autoFocus value={name} onChange={e => setName(e.target.value)} />
        </Field>
        <Field label="Email">
          <Input type="email" value={email} onChange={e => setEmail(e.target.value)} />
        </Field>
        <Field label="Password" hint="At least 8 characters">
          <Input type="password" value={password} onChange={e => setPassword(e.target.value)} />
        </Field>
        {error && <div className="text-[13px] text-danger">{error}</div>}
        <Button variant="primary" className="w-full" disabled={busy || !name || !email || !password}>
          {busy ? 'Joining...' : 'Create account and join'}
        </Button>
      </form>
    </AuthCard>
  );
}
