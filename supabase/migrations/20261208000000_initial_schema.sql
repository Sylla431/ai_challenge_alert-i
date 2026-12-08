-- Alert'I — branchement de l'app Expo sur le projet ruohxnngiorrfptgkfll
--
-- Les tables existantes (users, sos_signals, sensors, history, conseil, quiz,
-- questions, reponses, rewards, user_rewards, fcm_tokens) sont prioritaires :
-- cette migration ne renomme, ne supprime et ne modifie AUCUNE colonne existante.
-- Elle ne fait qu'ajouter : nouvelles tables, colonnes facultatives, policies, realtime.

-- ============================================================
-- 1. PROFILES (Supabase Auth) — indépendant de la table users existante
-- ============================================================
create table if not exists public.profiles (
  id          uuid primary key references auth.users (id) on delete cascade,
  nom         text,
  quartier    text,
  commune     text,
  telephone   text,
  role        text not null default 'resident'
              check (role in ('resident', 'enqueteur', 'admin')),
  created_at  timestamptz not null default now()
);

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
begin
  insert into public.profiles (id) values (new.id)
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer set search_path = ''
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'admin'
  );
$$;

create or replace function public.is_enqueteur_or_admin()
returns boolean
language sql
stable
security definer set search_path = ''
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role in ('enqueteur', 'admin')
  );
$$;

-- ============================================================
-- 2. SOS_SIGNALS (existante) — ajout de colonnes facultatives uniquement
-- ============================================================
-- user_id (integer, table users) reste intact ; l'app Expo renseigne auth_user_id.
alter table public.sos_signals
  add column if not exists auth_user_id      uuid references auth.users (id) on delete set null,
  add column if not exists signe_precurseur  text,
  add column if not exists niveau_eau_estime integer;

create index if not exists sos_signals_auth_user_id_idx on public.sos_signals (auth_user_id);
create index if not exists sos_signals_created_at_idx on public.sos_signals (created_at desc);

-- ============================================================
-- 3. NOUVELLES TABLES
-- ============================================================
create table if not exists public.community_knowledge (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid references auth.users (id) on delete set null default auth.uid(),
  titre        text not null,
  description  text,
  contenu      text,
  quartier     text,
  type         text,
  categorie    text,
  source_type  text,
  latitude     double precision,
  longitude    double precision,
  geo_lat      double precision,
  geo_lon      double precision,
  photo_url    text,
  valide       boolean not null default false,
  validated    boolean not null default false,
  pays         text default 'Mali',
  region       text,
  commune      text,
  porteur      text,
  confiance    integer default 3,
  created_at   timestamptz not null default now()
);
create index if not exists community_knowledge_created_at_idx on public.community_knowledge (created_at desc);
create index if not exists community_knowledge_user_id_idx on public.community_knowledge (user_id);
create index if not exists community_knowledge_validated_idx on public.community_knowledge (validated, categorie);

create table if not exists public.field_interviews (
  id                      uuid primary key default gen_random_uuid(),
  enqueteur_id            uuid references auth.users (id) on delete set null default auth.uid(),
  nom_interviewe          text,
  quartier                text,
  age                     integer,
  duree_residence         integer,
  historique_inondations  jsonb not null default '[]'::jsonb,
  signes_precurseurs      jsonb not null default '[]'::jsonb,
  zones_risque            jsonb not null default '[]'::jsonb,
  pratiques_adaptation    jsonb not null default '[]'::jsonb,
  ressources_reseaux      jsonb not null default '[]'::jsonb,
  recommandations         text,
  created_at              timestamptz not null default now()
);

create table if not exists public.flood_events (
  id                     uuid primary key default gen_random_uuid(),
  event_date             date not null,
  commune                text,
  quartier               text,
  latitude               double precision,
  longitude              double precision,
  precipitation_mm       double precision,
  precip_3d_mm           double precision,
  precip_7d_mm           double precision,
  precip_14d_mm          double precision,
  soil_saturation_index  double precision,
  flood_severity         double precision,
  label_source           text,
  data_source            text,
  created_at             timestamptz not null default now()
);
create index if not exists flood_events_event_date_idx on public.flood_events (event_date desc);

create table if not exists public.alertes_ia (
  id                uuid primary key default gen_random_uuid(),
  commune           text not null,
  niveau            text not null check (niveau in ('vigilance', 'alerte', 'urgence')),
  message           text not null,
  flood_severity    double precision,
  nb_sos_critiques  integer not null default 0,
  lu                boolean not null default false,
  created_at        timestamptz not null default now()
);
create index if not exists alertes_ia_created_at_idx on public.alertes_ia (created_at desc);

-- ============================================================
-- 4. VUE CARTE (savoirs validés + SOS géolocalisés)
-- ============================================================
create or replace view public.carte_markers_v
with (security_invoker = true) as
  select
    ck.id::text                               as marker_id,
    'savoir'::text                            as marker_type,
    ck.categorie,
    ck.titre                                  as label,
    coalesce(ck.contenu, ck.description)      as detail,
    ck.quartier,
    ck.commune,
    ck.pays,
    coalesce(ck.geo_lat, ck.latitude)         as latitude,
    coalesce(ck.geo_lon, ck.longitude)        as longitude,
    ck.source_type,
    ck.porteur,
    ck.confiance,
    null::text                                as statut,
    null::text                                as priorite,
    ck.created_at                             as signal_timestamp
  from public.community_knowledge ck
  where ck.validated
    and coalesce(ck.geo_lat, ck.latitude) is not null
    and coalesce(ck.geo_lon, ck.longitude) is not null
union all
  select
    s.id::text,
    'signalement'::text,
    s.type_urgence,
    s.description,
    s.signe_precurseur,
    s.localite,
    null::text,
    'Mali'::text,
    s.latitude,
    s.longitude,
    'citoyen'::text,
    null::text,
    null::integer,
    s.statut,
    s.priorite,
    coalesce(s.signal_timestamp, s.created_at)
  from public.sos_signals s;

-- ============================================================
-- 5. ROW LEVEL SECURITY
-- ============================================================
alter table public.profiles            enable row level security;
alter table public.community_knowledge enable row level security;
alter table public.field_interviews    enable row level security;
alter table public.flood_events        enable row level security;
alter table public.alertes_ia          enable row level security;

-- profiles : chacun gère son profil, sans pouvoir s'auto-promouvoir admin
create policy "profiles_select_own_or_admin" on public.profiles
  for select to authenticated
  using (id = auth.uid() or public.is_admin());
create policy "profiles_insert_own" on public.profiles
  for insert to authenticated
  with check (id = auth.uid() and (role <> 'admin' or public.is_admin()));
create policy "profiles_update_own" on public.profiles
  for update to authenticated
  using (id = auth.uid() or public.is_admin())
  with check ((id = auth.uid() and (role <> 'admin' or public.is_admin())) or public.is_admin());

-- sos_signals (existante, lecture publique déjà en place) : ajout création + gestion admin
create policy "sos_insert_app_user" on public.sos_signals
  for insert to authenticated with check (auth_user_id = auth.uid());
create policy "sos_update_admin" on public.sos_signals
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

-- sensors (existante, lecture publique déjà en place) : mise à jour admin
create policy "sensors_update_admin" on public.sensors
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

-- conseil (existante, RLS active sans policy = illisible) : lecture publique
create policy "conseil_select_all" on public.conseil
  for select to anon, authenticated using (true);

-- community_knowledge : lecture publique, création par l'utilisateur, modération admin
create policy "ck_select_all" on public.community_knowledge
  for select to anon, authenticated using (true);
create policy "ck_insert_own" on public.community_knowledge
  for insert to authenticated with check (user_id = auth.uid());
create policy "ck_update_admin" on public.community_knowledge
  for update to authenticated using (public.is_admin()) with check (public.is_admin());
create policy "ck_delete_admin" on public.community_knowledge
  for delete to authenticated using (public.is_admin());

-- field_interviews : enquêteurs et admins uniquement
create policy "fi_select_own_or_admin" on public.field_interviews
  for select to authenticated using (enqueteur_id = auth.uid() or public.is_admin());
create policy "fi_insert_enqueteur" on public.field_interviews
  for insert to authenticated
  with check (enqueteur_id = auth.uid() and public.is_enqueteur_or_admin());

-- flood_events : lecture publique, écriture admin
create policy "flood_events_select_all" on public.flood_events
  for select to anon, authenticated using (true);
create policy "flood_events_write_admin" on public.flood_events
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- alertes_ia : lecture pour tous, marquage "lu" par les connectés, création admin
-- (l'edge function agent-alerte écrit avec la service role key, qui ignore RLS)
create policy "alertes_select_all" on public.alertes_ia
  for select to anon, authenticated using (true);
create policy "alertes_update_lu" on public.alertes_ia
  for update to authenticated using (true) with check (true);
create policy "alertes_insert_admin" on public.alertes_ia
  for insert to authenticated with check (public.is_admin());

revoke update on public.alertes_ia from authenticated;
grant update (lu) on public.alertes_ia to authenticated;

-- ============================================================
-- 6. REALTIME
-- ============================================================
alter publication supabase_realtime add table public.sos_signals;
alter publication supabase_realtime add table public.alertes_ia;
