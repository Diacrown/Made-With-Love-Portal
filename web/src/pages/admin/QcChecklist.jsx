import { useState } from 'react';
import { supabase, q } from '../../lib/supabase';
import { useLoad } from '../../lib/hooks';
import { Card, Empty, ErrorScreen, Loading, useAction } from '../../components/ui';

export default function QcChecklist() {
  const { loading, error, data, reload } = useLoad(() => q(supabase.from('qc_checklist_items').select('*').order('sort_order')), []);
  const [run, busy] = useAction();
  const [label, setLabel] = useState('');

  const add = () => run(async () => {
    const t = label.trim();
    if (!t) return;
    const next = Math.max(0, ...data.map((i) => i.sort_order)) + 10;
    await q(supabase.from('qc_checklist_items').insert({ code: `item_${Date.now().toString(36)}`, label: t, sort_order: next }));
    setLabel(''); await reload({ silent: true });
  }, 'Item added');
  const patch = (code, fields, ok) => run(async () => {
    await q(supabase.from('qc_checklist_items').update(fields).eq('code', code));
    await reload({ silent: true });
  }, ok);
  const move = (i, dir) => run(async () => {
    const a = data[i], b = data[i + dir];
    if (!b) return;
    await Promise.all([
      q(supabase.from('qc_checklist_items').update({ sort_order: b.sort_order }).eq('code', a.code)),
      q(supabase.from('qc_checklist_items').update({ sort_order: a.sort_order }).eq('code', b.code)),
    ]);
    await reload({ silent: true });
  });

  return (
    <Card title="QC checklist">
      <p className="muted small">What QC specialists tick in the field app. Past inspections keep the wording they were done with. Phones pick up changes the next time they are online.</p>
      {loading && !data ? <Loading /> : error ? <ErrorScreen error={error} onRetry={reload} /> : data.length === 0 ? <Empty>No items.</Empty> : (
        <table className="table">
          <thead><tr><th>Order</th><th>Item</th><th>Active</th></tr></thead>
          <tbody>
            {data.map((it, i) => (
              <tr key={it.code}>
                <td><button className="btn" disabled={busy || i === 0} onClick={() => move(i, -1)} aria-label="Move up">↑</button>{' '}
                  <button className="btn" disabled={busy || i === data.length - 1} onClick={() => move(i, 1)} aria-label="Move down">↓</button></td>
                <td><input defaultValue={it.label} maxLength={120} style={{ width: '100%' }}
                  onBlur={(e) => e.target.value.trim() && e.target.value !== it.label && patch(it.code, { label: e.target.value.trim() }, 'Saved')} /></td>
                <td><input type="checkbox" checked={it.is_active} disabled={busy} onChange={(e) => patch(it.code, { is_active: e.target.checked }, 'Saved')} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="row gap" style={{ marginTop: 12 }}>
        <input value={label} maxLength={120} placeholder="New checklist item" onChange={(e) => setLabel(e.target.value)} style={{ flex: 1 }} />
        <button className="btn primary" disabled={busy || !label.trim()} onClick={add}>Add</button>
      </div>
    </Card>
  );
}
