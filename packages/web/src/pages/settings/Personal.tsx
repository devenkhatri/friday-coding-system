import { useCallback, useEffect, useState } from 'react';
import { Bell, BellOff, Hand, KeyRound, Moon, Palette, Sun } from 'lucide-react';
import { api, type ComputerSettings } from '../../api';
import { Button, Field, Input, Select, toastError, useToast } from '../../ui';
import { Section } from '../../components/settings/SettingsShell';
import { ACCENTS, useTheme } from '../../theme/ThemeProvider';
import { currentSubscription, disablePush, enablePush, pushSupported, testPush } from '../../lib/push';
import VoiceAssistant from './VoiceAssistant';

const legend = 'text-[10.5px] font-semibold text-faint uppercase tracking-wider mb-2';

// The one settings tab a member has: what only affects this person, and mostly
// only this device. Theme and accent are browser-local, notifications are per
// device, the assistant's shortcut and wake word belong to the desktop app on
// this machine, and the password is the one thing here that reaches the server.
export default function Personal() {
  return (
    <>
      <Appearance />
      <Notifications />
      {window.friday && <VoiceAssistant />}
      <ComputerControl />
      <Password />
    </>
  );
}

function Appearance() {
  const { theme, toggleTheme, accent, setAccent } = useTheme();
  return (
    <Section
      icon={<Palette size={15} className="text-accent" />}
      title="Appearance"
      sub="How Friday looks. Both are remembered in this browser rather than on the server, so each device can differ."
    >
      <div className="flex flex-wrap items-start gap-10">
        <div>
          <div className={legend}>Theme</div>
          <div className="flex gap-1.5">
            <Button
              size="sm"
              variant={theme === 'light' ? 'primary' : 'default'}
              onClick={() => theme !== 'light' && toggleTheme()}
            >
              <Sun size={13} /> Light
            </Button>
            <Button
              size="sm"
              variant={theme === 'dark' ? 'primary' : 'default'}
              onClick={() => theme !== 'dark' && toggleTheme()}
            >
              <Moon size={13} /> Dark
            </Button>
          </div>
        </div>
        <div>
          <div className={legend}>Accent color</div>
          <div className="flex gap-2">
            {ACCENTS.map(a => (
              <button
                key={a.id}
                onClick={() => setAccent(a.id)}
                title={a.label}
                aria-label={`${a.label} accent`}
                aria-pressed={accent === a.id}
                className={`w-6 h-6 rounded-full border-2 transition-transform ${
                  accent === a.id ? 'border-ink scale-110' : 'border-transparent hover:scale-105'
                }`}
                style={{ backgroundColor: a.swatch }}
              />
            ))}
          </div>
        </div>
      </div>
    </Section>
  );
}

function Notifications() {
  const toast = useToast();
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    currentSubscription()
      .then(sub => setOn(!!sub))
      .catch(() => {});
  }, []);

  const toggle = async () => {
    setBusy(true);
    try {
      if (on) {
        await disablePush();
        setOn(false);
        toast('Notifications off on this device');
      } else {
        await enablePush();
        setOn(true);
        await testPush().catch(() => {});
        toast('Notifications on: blocking questions, failures, and reviews reach this device');
      }
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      icon={on ? <Bell size={15} className="text-accent" /> : <BellOff size={15} className="text-accent" />}
      title="Notifications"
      sub="Push notifications for the things that stop a run: a blocking question, a failure, and a task reaching review. Each device you sign in on turns them on for itself."
    >
      {!pushSupported() ? (
        <div className="text-[13px] text-muted">
          This browser cannot receive push notifications. On iPhone, add Friday to the Home Screen from Safari's Share
          menu and turn them on there.
        </div>
      ) : (
        <div className="flex items-center gap-3">
          <Button variant={on ? 'default' : 'primary'} disabled={busy} onClick={() => void toggle()}>
            {on ? <BellOff size={13} /> : <Bell size={13} />}{' '}
            {on ? 'Turn off on this device' : 'Turn on for this device'}
          </Button>
          <span className="text-[12.5px] text-muted">
            Currently <b className={on ? 'text-ok' : 'text-muted'}>{on ? 'on' : 'off'}</b> on this device.
          </span>
        </div>
      )}
    </Section>
  );
}

const MEDIUM_LABEL = 'Medium-risk steps (change a file or a setting, set the clipboard)';

function ComputerControl() {
  const toast = useToast();
  const [medium, setMedium] = useState<ComputerSettings['policy']['medium'] | null>(null);

  const [failed, setFailed] = useState(false);

  const load = useCallback(() => {
    setFailed(false);
    api
      .get<ComputerSettings>('/api/computer/settings')
      .then(s => setMedium(s.policy.medium))
      .catch(() => setFailed(true));
  }, []);

  useEffect(() => load(), [load]);

  const change = async (next: string) => {
    if (next !== 'auto' && next !== 'ask') return;
    const prev = medium;
    setMedium(next);
    try {
      const saved = await api.put<ComputerSettings>('/api/computer/settings', { policy: { medium: next } });
      setMedium(saved.policy.medium);
      toast('Saved');
    } catch (err) {
      setMedium(prev);
      toastError(err);
    }
  };

  return (
    <Section
      icon={<Hand size={15} className="text-accent" />}
      title="Computer control"
      sub="What Friday may do on this machine without asking."
    >
      <div className="text-[13px] text-ink mb-1.5">{MEDIUM_LABEL}</div>
      {failed ? (
        <div className="flex items-center gap-2 text-[12.5px] text-muted">
          Could not load.
          <Button size="sm" onClick={load}>
            Retry
          </Button>
        </div>
      ) : (
        <Select
          aria-label={MEDIUM_LABEL}
          value={medium ?? 'auto'}
          disabled={medium === null}
          onChange={e => void change(e.target.value)}
        >
          <option value="auto">Run without asking</option>
          <option value="ask">Ask me first</option>
        </Select>
      )}
      <div className="mt-2 text-[12.5px] text-muted">
        High-risk steps, such as deleting, sending or paying, always ask first.
      </div>
    </Section>
  );
}

function Password() {
  const toast = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [busy, setBusy] = useState(false);

  const change = async () => {
    setBusy(true);
    try {
      await api.post('/api/auth/password', { current, password: next });
      toast('Password changed');
      setCurrent('');
      setNext('');
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      icon={<KeyRound size={15} className="text-accent" />}
      title="Password"
      sub="Changing it here signs nothing else out; the sessions already open stay open."
    >
      <div className="grid grid-cols-1 gap-3 max-w-96">
        <Field label="Current password">
          <Input type="password" value={current} onChange={e => setCurrent(e.target.value)} />
        </Field>
        <Field label="New password" hint="At least 8 characters">
          <Input type="password" value={next} onChange={e => setNext(e.target.value)} />
        </Field>
      </div>
      <div className="mt-3">
        <Button variant="primary" disabled={busy || !current || !next} onClick={() => void change()}>
          Change password
        </Button>
      </div>
    </Section>
  );
}
