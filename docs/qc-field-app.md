# QC field app

Mobile-first, offline-capable screens for QC specialists at `/qc` (installable as a home-screen app).

**Flow:** QC queue (jobs at stage *QC*) -> inspect (checklist, gross weight, photos, notes) -> Pass / Fail.
A pass records the `qc_passed` milestone (unlocks "QC passed -> Ready to ship"); a fail clears it. The back
office still moves the job between stages.

**Offline:** the queue and checklist are cached on the device after each online load. An inspection is saved to
IndexedDB first (photos included), then sent by `submit_qc_inspection`, which is idempotent on a device-made
`client_id`, so retries never double-record. Items sync on reconnect, on reopening the app and every minute.
If the server refuses one (job moved on, permission lost) it stays in the Outbox with the reason, to retry or
discard. The service worker (`web/public/sw.js`, production builds only) keeps the app shell; the last
role/permission set is cached so a signed-in user can open the app offline.

**Back end** (`supabase/migrations/20261024000015_qc_module.sql`): permission `qc.inspect` (admin, office_admin,
back_office, qc), tables `qc_checklist_items` (admin-editable) and `qc_inspections` (written only by the RPC),
`job_files.qc_inspection_id` for photos, storage/insert policies letting `qc.inspect` attach `qc` photos.

**Limits:** the first load needs a connection; a user must have signed in online once on the device.

**Back office views:** the job's Activity tab lists QC inspections (result, inspector, weight vs the target
weight, unticked items, notes, photos); Admin -> QC checklist edits the checklist.

**Tested:** all migrations apply on a clean Postgres 16 with a Supabase auth/storage stub, and
`submit_qc_inspection` was exercised as a QC user and a non-QC user (pass/fail rules, wrong stage, retry with the
same client id, milestone set/cleared, direct insert blocked, photo linking). Build with
`VITE_SUPABASE_URL`/`VITE_SUPABASE_ANON_KEY` set; without them the bundle is just the "not configured" screen.
