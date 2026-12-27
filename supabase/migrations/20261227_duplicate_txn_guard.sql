-- Duplicate Transaction ID: DB-level guard (Faisal approved 27 Dec 2026)
-- Old duplicate (e.g. Rs.40) is flagged only; no balance clawback.
alter table public.deposits add column if not exists txn_norm text
  generated always as (lower(regexp_replace(split_part(split_part(coalesce(txn_id,''),'|',1),'•',1),'[^a-zA-Z0-9]','','g'))) stored;
alter table public.deposits add column if not exists duplicate_flag boolean not null default false;
-- Flag later duplicates among pending/approved (keep earliest), no money change
update public.deposits d set duplicate_flag=true
where d.status in ('pending','approved') and d.txn_norm<>''
  and exists (select 1 from public.deposits e
    where e.txn_norm=d.txn_norm and e.status in ('pending','approved') and e.id<d.id);
create unique index if not exists deposits_txn_norm_unique
  on public.deposits (txn_norm)
  where txn_norm<>'' and status in ('pending','approved') and not duplicate_flag;
