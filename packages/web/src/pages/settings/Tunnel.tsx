import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Radio } from 'lucide-react';
import QRCode from 'qrcode';
import { api } from '../../api';
import { Badge, Button, Spinner, toastError, useToast } from '../../ui';
import { Section } from '../../components/settings/SettingsShell';

// A public URL for this instance, on demand. Starting and stopping take effect
// at once, so nothing here goes through the tab's draft.
export default function Tunnel() {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [qr, setQr] = useState<string | null>(null);

  const { data } = useQuery<{ status: string; url: string | null; error: string | null; installed: boolean }>({
    queryKey: ['tunnel'],
    queryFn: () => api.get('/api/tunnel'),
    refetchInterval: q => (q.state.data?.status === 'starting' ? 2000 : 30_000),
  });

  useEffect(() => {
    if (data?.url)
      QRCode.toDataURL(data.url, { margin: 1, width: 168 })
        .then(setQr)
        .catch(() => setQr(null));
    else setQr(null);
  }, [data?.url]);

  const act = async (path: string) => {
    setBusy(true);
    try {
      await api.post(path);
      void qc.invalidateQueries({ queryKey: ['tunnel'] });
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      icon={<Radio size={15} className="text-accent" />}
      title="Remote access"
      sub="A Cloudflare quick tunnel gives this Friday a temporary public https URL - open it on your phone, sign in once, and turn on notifications there. The URL changes each time the tunnel starts; your login is the lock on the door."
    >
      {!data ? (
        <Spinner />
      ) : !data.installed ? (
        <div className="text-[13px] text-muted">
          Needs the cloudflared CLI. Install it, then come back:
          <pre className="mt-2 bg-bg border border-bord rounded-lg px-3 py-2 font-mono text-[12px] text-ink">
            winget install Cloudflare.cloudflared
          </pre>
        </div>
      ) : (
        <div className="flex items-start gap-5 flex-wrap">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 mb-3">
              <Badge
                color={data.status === 'running' ? 'var(--green)' : data.status === 'error' ? 'var(--red)' : undefined}
                soft={data.status !== 'stopped'}
              >
                {data.status}
              </Badge>
              {data.status === 'running' && data.url && (
                <a
                  href={data.url}
                  target="_blank"
                  rel="noreferrer"
                  className="text-[13px] font-mono text-accent hover:underline truncate"
                >
                  {data.url}
                </a>
              )}
              {data.error && <span className="text-[12px] text-danger">{data.error}</span>}
            </div>
            <div className="flex gap-2">
              {data.status === 'running' || data.status === 'starting' ? (
                <Button variant="danger" size="sm" disabled={busy} onClick={() => void act('/api/tunnel/stop')}>
                  Stop tunnel
                </Button>
              ) : (
                <Button variant="primary" size="sm" disabled={busy} onClick={() => void act('/api/tunnel/start')}>
                  Start tunnel
                </Button>
              )}
              {data.status === 'running' && data.url && (
                <Button
                  size="sm"
                  onClick={() =>
                    void (async () => {
                      try {
                        await navigator.clipboard.writeText(data.url!);
                        toast('URL copied');
                      } catch {
                        /* clipboard unavailable */
                      }
                    })()
                  }
                >
                  Copy URL
                </Button>
              )}
            </div>
            <div className="text-[12px] text-faint mt-3">
              The tunnel starts again automatically with the server while enabled. On iPhone, open the URL in Safari and
              use Share, then Add to Home Screen to enable notifications.
            </div>
          </div>
          {qr && (
            <div className="shrink-0 bg-white rounded-xl p-2" title="Scan with your phone">
              <img src={qr} alt="QR code for the remote URL" width={168} height={168} />
            </div>
          )}
        </div>
      )}
    </Section>
  );
}
