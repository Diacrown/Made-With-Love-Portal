import { supabase, q } from '../lib/supabase';
import { uploadJobFile } from '../lib/files';
import { kvGet, kvSet, outboxAll, outboxPut, outboxDelete } from './store';

/** Reads that work offline: try the network, remember the answer, fall back to the last one. */
async function cached(key, loader) {
  try {
    const data = await loader();
    kvSet(key, { data, at: Date.now() }).catch(() => {});
    return { data, at: Date.now(), stale: false };
  } catch (e) {
    const hit = await kvGet(key).catch(() => null);
    if (hit) return { ...hit, stale: true };
    throw e;
  }
}

export const loadQueue = () => cached('queue', async () => {
  const [stage] = await q(supabase.from('job_stages').select('id').eq('code', 'qc_ready').limit(1));
  if (!stage) return [];
  return q(supabase.from('jobs')
    .select('id, job_no, title, item_type, quantity, due_date, is_rush, target_metal_weight, metal_tone, stamping, stamping_location, engrave_text, size_label, product_specs, customer:customers(alias)')
    .eq('stage_id', stage.id).order('is_rush', { ascending: false }).order('due_date', { nullsFirst: false }));
});

export const loadChecklist = () => cached('checklist', () =>
  q(supabase.from('qc_checklist_items').select('code, label').eq('is_active', true).order('sort_order')));

/** Queue an inspection on the device. It is saved before any network call, so nothing is lost offline. */
export async function queueInspection({ job, result, checklist, weightG, notes, photos }) {
  const item = {
    clientId: crypto.randomUUID(), createdAt: Date.now(), inspectedAt: new Date().toISOString(),
    jobId: job.id, jobNo: job.job_no, title: job.title,
    result, checklist, weightG: weightG === '' || weightG == null ? null : Number(weightG), notes: notes || '',
    photos: photos.map((f) => ({ id: crypto.randomUUID(), blob: f, name: f.name || 'photo.jpg', type: f.type, done: false })),
    inspectionId: null, status: 'pending', error: null, attempts: 0,
  };
  await outboxPut(item);
  flush();
  return item;
}

const isNetwork = (e) => !navigator.onLine || /fetch|network|load failed|timeout/i.test(e?.message || '');
let running = null;

/** Send everything waiting. Network trouble keeps items queued; a server refusal parks them as "rejected". */
export function flush() {
  if (running) return running;
  running = (async () => {
    const result = { sent: 0, rejected: 0, offline: false };
    for (const it of await outboxAll()) {
      if (it.status === 'rejected') continue;
      try {
        if (!it.inspectionId) {
          const row = await q(supabase.rpc('submit_qc_inspection', {
            p_client_id: it.clientId, p_job: it.jobId, p_result: it.result, p_checklist: it.checklist,
            p_weight_g: it.weightG, p_notes: it.notes, p_inspected_at: it.inspectedAt,
          }));
          it.inspectionId = row.id;
          await outboxPut(it);
        }
        for (const p of it.photos) {
          if (p.done) continue;
          const file = new File([p.blob], p.name, { type: p.type });
          await uploadJobFile(it.jobId, file, 'qc', { qc_inspection_id: it.inspectionId });
          p.done = true;
          await outboxPut(it);
        }
        await outboxDelete(it.clientId);
        result.sent += 1;
      } catch (e) {
        if (isNetwork(e)) { result.offline = true; break; }
        // Server said no (e.g. job moved on, permission). Keep it so the inspector can read why.
        it.status = 'rejected'; it.error = e.message || String(e); it.attempts += 1;
        await outboxPut(it);
        result.rejected += 1;
      }
    }
    return result;
  })().finally(() => { running = null; });
  return running;
}

export async function retryItem(id) {
  const all = await outboxAll();
  const it = all.find((x) => x.clientId === id);
  if (it) { it.status = 'pending'; it.error = null; await outboxPut(it); }
  return flush();
}

// Sync by itself when the connection returns, the app is reopened, and every minute while open.
export function startAutoSync() {
  const go = () => { if (navigator.onLine) flush().catch(() => {}); };
  window.addEventListener('online', go);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) go(); });
  const t = setInterval(go, 60000);
  go();
  return () => { window.removeEventListener('online', go); clearInterval(t); };
}
