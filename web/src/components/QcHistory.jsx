import { useEffect, useState } from 'react';
import { supabase, q } from '../lib/supabase';
import { useLoad, fmtDate } from '../lib/hooks';
import { signedUrls } from '../lib/files';
import { Card, Empty, Loading, Pill } from './ui';

/** QC inspections for a job: result, who, weight, failed items, notes and photos. */
export default function QcHistory({ jobId, targetWeight }) {
  const { loading, data } = useLoad(async () => {
    const rows = await q(supabase.from('qc_inspections').select('*').eq('job_id', jobId).order('inspected_at', { ascending: false }));
    const files = rows.length ? await q(supabase.from('job_files').select('id, qc_inspection_id, storage_path, file_name').eq('job_id', jobId).eq('kind', 'qc')) : [];
    const ids = [...new Set(rows.map((r) => r.inspected_by))];
    const names = ids.length ? await q(supabase.rpc('staff_names', { p_ids: ids })) : [];
    return { rows, files, names: Object.fromEntries(names.map((n) => [n.id, n.full_name])) };
  }, [jobId]);
  const [urls, setUrls] = useState({});
  useEffect(() => { if (data?.files.length) signedUrls(data.files.map((f) => f.storage_path)).then(setUrls).catch(() => {}); }, [data]);

  if (loading && !data) return <Loading />;
  return (
    <Card title="QC inspections">
      {data.rows.length === 0 ? <Empty>No QC inspection recorded yet.</Empty> : (
        <ul className="timeline">
          {data.rows.map((r) => {
            const failed = (r.checklist || []).filter((c) => !c.ok);
            const diff = targetWeight != null && r.weight_g != null ? Number(r.weight_g) - Number(targetWeight) : null;
            return (
              <li key={r.id}>
                <b><Pill tone={r.result === 'pass' ? 'good' : 'bad'}>{r.result === 'pass' ? 'Pass' : 'Fail'}</Pill> Inspected by {data.names[r.inspected_by] || 'a colleague'}</b>
                <small className="muted"> · {fmtDate(r.inspected_at)}</small>
                {r.weight_g != null && <div className="small">Weight {r.weight_g} g{diff != null && <span className="muted"> ({diff >= 0 ? '+' : ''}{diff.toFixed(3)} g vs target {targetWeight} g)</span>}</div>}
                {failed.length > 0 && <div className="small">Not ticked: {failed.map((c) => c.label).join('; ')}</div>}
                {r.notes && <div className="quote">{r.notes}</div>}
                <div className="row gap" style={{ flexWrap: 'wrap' }}>
                  {data.files.filter((f) => f.qc_inspection_id === r.id && urls[f.storage_path]).map((f) => (
                    <a key={f.id} href={urls[f.storage_path]} target="_blank" rel="noreferrer"><img src={urls[f.storage_path]} alt={f.file_name} style={{ width: 72, height: 72, objectFit: 'cover', borderRadius: 6 }} /></a>
                  ))}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
