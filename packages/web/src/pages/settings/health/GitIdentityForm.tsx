import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, type GitIdentity } from '../../../api';
import { useUser } from '../../../App';
import { Button, Field, Input, toastError, useToast } from '../../../ui';

// The name and email every change an agent saves is signed with. It is a form
// rather than a button because there is nothing to install and nobody to sign in
// to: the answer is two words only the person can give.

export function GitIdentityForm({
  identity,
  ok,
  open,
  onSaved,
}: {
  identity?: GitIdentity;
  ok: boolean;
  // Shown on its own when the machine has no identity; behind the row's Change
  // button once it has one.
  open: boolean;
  onSaved: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const me = useUser();
  const [seeded, setSeeded] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [saving, setSaving] = useState(false);

  // Seeded once, from the machine's Git config, and from the Friday account when
  // the machine has nothing yet: the person signing in here is almost always the
  // person the commits should carry. A later refetch must not overwrite typing.
  useEffect(() => {
    if (seeded || !identity) return;
    setSeeded(true);
    const blank = !identity.name && !identity.email;
    setName(blank ? (me?.name ?? '') : identity.name);
    setEmail(blank ? (me?.email ?? '') : identity.email);
  }, [identity, me, seeded]);

  const save = async () => {
    setSaving(true);
    try {
      await api.put<GitIdentity>('/api/setup/git-identity', { name: name.trim(), email: email.trim() });
      toast('Saved');
      onSaved();
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['doctor'] }),
        qc.invalidateQueries({ queryKey: ['setup'] }),
      ]);
    } catch (err) {
      toastError(err);
    } finally {
      setSaving(false);
    }
  };

  if (ok && !open) return null;

  return (
    <div className="mt-2 flex items-end gap-2 flex-wrap max-w-lg">
      <div className="flex-1 min-w-36">
        <Field label="Name">
          <Input value={name} placeholder="Ada Lovelace" onChange={e => setName(e.target.value)} />
        </Field>
      </div>
      <div className="flex-1 min-w-44">
        <Field label="Email">
          <Input value={email} type="email" placeholder="ada@example.com" onChange={e => setEmail(e.target.value)} />
        </Field>
      </div>
      <Button
        size="sm"
        variant="primary"
        disabled={saving || !name.trim() || !email.trim()}
        onClick={() => void save()}
      >
        {saving ? 'Saving...' : 'Save'}
      </Button>
    </div>
  );
}
