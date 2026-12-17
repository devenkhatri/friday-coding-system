import { useState } from 'react';
import { api } from '../api';
import { Button, Input, Field } from '../ui';
import { AuthCard } from './Login';

export default function Setup() {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.post('/api/auth/setup', { name, email, password });
      location.href = '/setup';
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
      setBusy(false);
    }
  };

  return (
    <AuthCard title="Set up Friday" subtitle="Create the owner account for this workspace">
      <form onSubmit={e => void submit(e)} className="space-y-3.5">
        <Field label="Your name">
          <Input autoFocus value={name} onChange={e => setName(e.target.value)} placeholder="Ada Lovelace" />
        </Field>
        <Field label="Email">
          <Input type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@company.com" />
        </Field>
        <Field label="Password" hint="At least 8 characters">
          <Input type="password" value={password} onChange={e => setPassword(e.target.value)} />
        </Field>
        {error && <div className="text-[13px] text-danger">{error}</div>}
        <Button variant="primary" className="w-full" disabled={busy || !name || !email || !password}>
          {busy ? 'Creating workspace...' : 'Create workspace'}
        </Button>
      </form>
    </AuthCard>
  );
}
