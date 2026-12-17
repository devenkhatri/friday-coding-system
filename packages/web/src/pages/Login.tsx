import { useState } from 'react';
import { Logo } from '../components/Logo';
import { api } from '../api';
import { Button, Input, Field } from '../ui';

function AuthCard({ title, subtitle, children }: { title: string; subtitle: string; children: React.ReactNode }) {
  return (
    <div className="h-full flex items-center justify-center px-4">
      <div className="w-[380px] max-w-full fade-in">
        <div className="flex items-center gap-2.5 mb-7 justify-center">
          <Logo size={34} wordSize={24} descriptor />
        </div>
        <div className="bg-panel border border-bord rounded-2xl p-6 shadow-[var(--shadow-sm)]">
          <h1 className="text-[17px] font-semibold text-ink-strong">{title}</h1>
          <p className="text-[13px] text-muted mt-0.5 mb-5">{subtitle}</p>
          {children}
        </div>
        <p className="text-center text-[12px] text-faint mt-4">
          Your AI workplace. Agents do the work; you make the calls.
        </p>
      </div>
    </div>
  );
}

export { AuthCard };

export default function Login({ googleEnabled }: { googleEnabled: boolean }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.post('/api/auth/login', { email, password });
      location.href = '/';
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
      setBusy(false);
    }
  };

  return (
    <AuthCard title="Welcome back" subtitle="Sign in to your workspace">
      <form onSubmit={e => void submit(e)} className="space-y-3.5">
        <Field label="Email">
          <Input
            autoFocus
            type="email"
            value={email}
            onChange={e => setEmail(e.target.value)}
            placeholder="you@company.com"
          />
        </Field>
        <Field label="Password">
          <Input type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder="********" />
        </Field>
        {error && <div className="text-[13px] text-danger">{error}</div>}
        <Button variant="primary" className="w-full" disabled={busy || !email || !password}>
          {busy ? 'Signing in...' : 'Sign in'}
        </Button>
        {googleEnabled && (
          <a href="/api/auth/google" className="block">
            <Button type="button" className="w-full">
              Continue with Google
            </Button>
          </a>
        )}
      </form>
    </AuthCard>
  );
}
