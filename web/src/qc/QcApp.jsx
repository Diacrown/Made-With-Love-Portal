import { useCallback, useEffect, useState } from 'react';
import { Link, NavLink, Navigate, Route, Routes, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthProvider';
import { useToast } from '../components/ui';
import { mapError } from '../lib/errors';
import { flush, loadChecklist, loadQueue, queueInspection, retryItem, startAutoSync } from './sync';
import { outboxAll, outboxDelete } from './store';
import { compressPhoto } from './photo';
import './qc.css';

function useOnline() {
  const [on, setOn] = useState(navigator.onLine);
  useEffect(() => {
    const u = () => setOn(navigator.onLine);
    window.addEventListener('online', u); window.addEventListener('offline', u);
    return () => { window.removeEventListener('online', u); window.removeEventListener('offline', u); };
  }, []);
  return on;
}

function useOutbox() {
  const [items, setItems] = useState([]);
  const refresh = useCallback(() => outboxAll().then(setItems).catch(() => {}), []);
  useEffect(() => { refresh(); window.addEventListener('qc-outbox', refresh); return () => window.removeEventListener('qc-outbox', refresh); }, [refresh]);
  return items;
}

/** Cached read: shows the last good copy immediately when offline. */
function useCached(loader) {
  const [s, setS] = useState({ loading: true });
  const load = useCallback(() => {
    setS((p) => ({ ...p, loading: true }));
    loader().then((r) => setS({ ...r, loading: false })).catch((error) => setS({ loading: false, error }));
  }, [loader]);
  useEffect(() => { load(); window.addEventListener('online', load); return () => window.removeEventListener('online', load); }, [load]);
  return [s, load];
}

function Shell({ title, back, children }) {
  const online = useOnline();
  const pending = useOutbox().filter((i) => i.status !== 'rejected').length;
  const { signOut } = useAuth();
  return (
    <div className="qc">
      <header className="qc-bar">
        {back ? <Link to={back} className="qc-back" aria-label="Back">‹</Link> : <img className="qc-logo" src="/logo.svg" alt="Made With Love" />}
        <h1>{title}</h1>
        <Link to="/qc/outbox" className={`qc-chip ${online ? (pending ? 'warn' : 'good') : 'bad'}`}>
          {online ? (pending ? `${pending} to send` : 'Online') : `Offline${pending ? ` · ${pending}` : ''}`}
        </Link>
      </header>
      <main className="qc-main">{children}</main>
      <nav className="qc-nav">
        <NavLink to="/qc" end>Jobs</NavLink>
        <NavLink to="/qc/outbox">Outbox</NavLink>
        <Link to="/">Portal</Link>
        <button onClick={() => signOut()}>Sign out</button>
      </nav>
    </div>
  );
}

function Queue() {
  const [s, reload] = useCached(loadQueue);
  const outbox = useOutbox();
  const done = new Set(outbox.map((o) => o.jobId));
  return (
    <Shell title="QC queue">
      {s.stale && <p className="qc-note">Offline: showing the list from {new Date(s.at).toLocaleString()}.</p>}
      {s.loading && !s.data && <p className="muted">Loading…</p>}
      {s.error && !s.data && <p className="qc-note bad">Could not load the queue and nothing is saved on this device yet. Connect once to load it. <button className="qc-btn" onClick={reload}>Retry</button></p>}
      {s.data?.length === 0 && <p className="muted">Nothing is waiting for QC.</p>}
      <ul className="qc-list">
        {s.data?.map((j) => (
          <li key={j.id}>
            <Link to={`/qc/job/${j.id}`} className="qc-card">
              <div className="qc-row"><b className="mono">{j.job_no}</b>
                {j.is_rush && <span className="qc-chip bad">Rush</span>}
                {done.has(j.id) && <span className="qc-chip good">Inspected · queued</span>}</div>
              <div>{j.title || j.item_type || 'Untitled job'}</div>
              <div className="muted small">{[j.customer?.alias, j.quantity && `${j.quantity} pc`, j.due_date && `due ${j.due_date}`].filter(Boolean).join(' · ')}</div>
            </Link>
          </li>
        ))}
      </ul>
      <button className="qc-btn ghost" onClick={reload}>Refresh</button>
    </Shell>
  );
}

function Inspect() {
  const { id } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const [qs] = useCached(loadQueue);
  const [cl] = useCached(loadChecklist);
  const job = qs.data?.find((j) => String(j.id) === id);
  const [ticks, setTicks] = useState({});
  const [weight, setWeight] = useState('');
  const [notes, setNotes] = useState('');
  const [photos, setPhotos] = useState([]);
  const [busy, setBusy] = useState(false);
  const items = cl.data || [];
  const allOk = items.length > 0 && items.every((i) => ticks[i.code] === true);

  if (qs.loading && !qs.data) return <Shell title="Inspect" back="/qc"><p className="muted">Loading…</p></Shell>;
  if (!job) return <Shell title="Inspect" back="/qc"><p className="qc-note">This job is not in the QC queue (it may have moved on).</p></Shell>;

  const submit = async (result) => {
    if (result === 'fail' && !notes.trim()) { toast('Say what failed in the notes first', 'warn'); return; }
    if (result === 'pass' && !allOk) { toast('Tick every item to pass', 'warn'); return; }
    setBusy(true);
    try {
      await queueInspection({
        job, result, weightG: weight, notes, photos,
        checklist: items.map((i) => ({ code: i.code, label: i.label, ok: ticks[i.code] === true })),
      });
      toast(navigator.onLine ? 'Saved, sending…' : 'Saved on this device. It will send when you are online.', 'good');
      navigate('/qc');
    } catch (e) {
      toast(`Could not save on this device: ${mapError(e).message}`, 'bad');
    } finally { setBusy(false); }
  };

  return (
    <Shell title={job.job_no} back="/qc">
      <section className="qc-card static">
        <div><b>{job.title || job.item_type}</b></div>
        <div className="muted small">{[job.customer?.alias, job.quantity && `${job.quantity} pc`, job.size_label && `size ${job.size_label}`, job.metal_tone].filter(Boolean).join(' · ')}</div>
        {job.target_metal_weight != null && <div className="small">Target metal weight: <b>{job.target_metal_weight} g</b></div>}
        {(job.stamping || job.engrave_text) && <div className="small">{job.stamping && <>Stamp: <b>{job.stamping}</b> {job.stamping_location} </>}{job.engrave_text && <>Engrave: <b>{job.engrave_text}</b></>}</div>}
        {job.product_specs && <details><summary className="small">Specs</summary><p className="small pre">{job.product_specs}</p></details>}
      </section>

      <h2>Checklist</h2>
      {cl.error && !cl.data && <p className="qc-note bad">Checklist not available offline yet. Connect once to load it.</p>}
      <ul className="qc-checks">
        {items.map((i) => (
          <li key={i.code}>
            <label><input type="checkbox" checked={ticks[i.code] === true} onChange={(e) => setTicks({ ...ticks, [i.code]: e.target.checked })} /><span>{i.label}</span></label>
          </li>
        ))}
      </ul>

      <h2>Weight</h2>
      <label className="qc-field">Gross weight (g)
        <input inputMode="decimal" value={weight} onChange={(e) => setWeight(e.target.value.replace(/[^\d.]/g, ''))} placeholder="0.000" />
      </label>

      <h2>Photos</h2>
      <label className="qc-btn ghost file">
        📷 Add photo
        <input type="file" accept="image/*" capture="environment" multiple hidden
          onChange={async (e) => { const picked = Array.from(e.target.files); e.target.value = ''; const small = await Promise.all(picked.map(compressPhoto)); setPhotos((p) => [...p, ...small]); }} />
      </label>
      <div className="qc-thumbs">
        {photos.map((f, n) => (
          <div key={n} className="qc-thumb"><img src={URL.createObjectURL(f)} alt="" onLoad={(e) => URL.revokeObjectURL(e.target.src)} />
            <button aria-label="Remove photo" onClick={() => setPhotos(photos.filter((_, k) => k !== n))}>×</button></div>
        ))}
      </div>

      <label className="qc-field">Notes
        <textarea rows="3" maxLength="1000" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Required when failing" />
      </label>

      <div className="qc-actions">
        <button className="qc-btn bad" disabled={busy} onClick={() => submit('fail')}>Fail</button>
        <button className="qc-btn good" disabled={busy || !allOk} onClick={() => submit('pass')}>Pass</button>
      </div>
    </Shell>
  );
}

function Outbox() {
  const items = useOutbox();
  const toast = useToast();
  const online = useOnline();
  const sendNow = async () => {
    const r = await flush().catch(() => ({ offline: true }));
    toast(r.offline ? 'Still offline' : r.rejected ? `${r.sent} sent, ${r.rejected} refused` : `${r.sent} sent`, r.rejected ? 'warn' : 'good');
  };
  return (
    <Shell title="Outbox" back="/qc">
      {items.length === 0 && <p className="muted">Everything has been sent.</p>}
      <ul className="qc-list">
        {items.map((i) => (
          <li key={i.clientId} className="qc-card static">
            <div className="qc-row"><b className="mono">{i.jobNo}</b>
              <span className={`qc-chip ${i.result === 'pass' ? 'good' : 'bad'}`}>{i.result}</span>
              <span className={`qc-chip ${i.status === 'rejected' ? 'bad' : 'warn'}`}>{i.status === 'rejected' ? 'Refused' : 'Waiting'}</span></div>
            <div className="muted small">{new Date(i.inspectedAt).toLocaleString()} · {i.photos.filter((p) => p.done).length}/{i.photos.length} photos sent</div>
            {i.error && <p className="qc-note bad small">{i.error}</p>}
            {i.status === 'rejected' && (
              <div className="qc-row">
                <button className="qc-btn" onClick={() => retryItem(i.clientId)}>Retry</button>
                <button className="qc-btn ghost" onClick={() => window.confirm('Discard this inspection from the device?') && outboxDelete(i.clientId)}>Discard</button>
              </div>)}
          </li>
        ))}
      </ul>
      {items.length > 0 && <button className="qc-btn" disabled={!online} onClick={sendNow}>{online ? 'Send now' : 'Offline'}</button>}
    </Shell>
  );
}

export default function QcApp() {
  const { can } = useAuth();
  useEffect(() => startAutoSync(), []);
  if (!can('qc.inspect')) return <Navigate to="/" replace />;
  return (
    <Routes>
      <Route index element={<Queue />} />
      <Route path="job/:id" element={<Inspect />} />
      <Route path="outbox" element={<Outbox />} />
      <Route path="*" element={<Navigate to="/qc" replace />} />
    </Routes>
  );
}
