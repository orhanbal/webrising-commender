import crypto from "node:crypto";
import pg from "pg";

const { Pool } = pg;

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required");

export const db = new Pool({
  connectionString,
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 8_000,
});

export async function migrate() {
  const client = await db.connect();
  try {
    await client.query("begin");
    await client.query(
      "select pg_advisory_xact_lock(hashtext('webrising-commender:migrate'))",
    );
    const migrationSql = `
    create extension if not exists pgcrypto;

    create table if not exists organizations (
      id uuid primary key default gen_random_uuid(),
      name text not null,
      created_at timestamptz not null default now()
    );

    alter table organizations add column if not exists relay_region text;

    create table if not exists relay_nodes (
      id text primary key,
      region text not null,
      public_ws_url text not null,
      internal_base_url text not null,
      max_devices integer not null default 10000 check (max_devices>0),
      enabled boolean not null default true,
      drain boolean not null default false,
      last_seen_at timestamptz not null default now(),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create index if not exists relay_nodes_region_health_idx
      on relay_nodes(region,enabled,drain,last_seen_at desc);

    create table if not exists users (
      id uuid primary key default gen_random_uuid(),
      email text not null,
      password_hash text not null,
      disabled_at timestamptz,
      last_login_at timestamptz,
      created_at timestamptz not null default now()
    );
    create unique index if not exists users_email_lower_uidx on users(lower(email));

    -- Never automatically verify accounts in recurring migrations.
    -- Backfills must be an explicit, audited one-off migration.
    alter table users add column if not exists email_verified_at timestamptz;

    create table if not exists pending_signups (
      id uuid primary key default gen_random_uuid(),
      email text not null,
      password_hash text not null,
      workspace_name text not null,
      token_hash text not null unique,
      expires_at timestamptz not null,
      consumed_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create unique index if not exists pending_signups_email_lower_uidx
      on pending_signups(lower(email));
    create index if not exists pending_signups_expiry_idx
      on pending_signups(expires_at);

    create table if not exists auth_tokens (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references users(id) on delete cascade,
      purpose text not null check (purpose in ('password_reset')),
      token_hash text not null unique,
      expires_at timestamptz not null,
      consumed_at timestamptz,
      created_at timestamptz not null default now()
    );
    create index if not exists auth_tokens_user_purpose_idx
      on auth_tokens(user_id,purpose,created_at desc);

    create table if not exists mail_outbox (
      id bigserial primary key,
      recipient_hash text not null,
      payload_nonce text not null,
      payload_ciphertext text not null,
      payload_tag text not null,
      attempts integer not null default 0,
      next_attempt_at timestamptz not null default now(),
      locked_at timestamptz,
      locked_by text,
      sent_at timestamptz,
      failed_at timestamptz,
      last_error text,
      created_at timestamptz not null default now()
    );
    create index if not exists mail_outbox_delivery_idx
      on mail_outbox(sent_at,next_attempt_at,created_at)
      where sent_at is null;
    alter table mail_outbox add column if not exists failed_at timestamptz;

    create table if not exists organization_members (
      organization_id uuid not null references organizations(id) on delete cascade,
      user_id uuid not null references users(id) on delete cascade,
      role text not null check (role in ('viewer','operator','admin','owner')),
      created_at timestamptz not null default now(),
      primary key (organization_id,user_id)
    );
    create index if not exists organization_members_user_idx on organization_members(user_id);

    create table if not exists legal_page_revisions (
      id bigserial primary key,
      page text not null check(page in ('privacy','terms','refund')),
      locale text not null check(locale in ('en','tr')),
      title text not null check(length(title) between 1 and 160),
      body text not null check(length(body) between 20 and 30000),
      state text not null default 'draft' check(state in ('draft','published')),
      created_by uuid references users(id) on delete set null,
      created_at timestamptz not null default now()
    );
    create unique index if not exists legal_page_one_published
      on legal_page_revisions(page,locale) where state='published';
    -- Refund policy page (Paddle requires one). Widen the original check once.
    do $$ begin
      if exists (select 1 from pg_constraint where conname='legal_page_revisions_page_check'
                  and pg_get_constraintdef(oid) not like '%refund%') then
        alter table legal_page_revisions drop constraint legal_page_revisions_page_check;
        alter table legal_page_revisions add constraint legal_page_revisions_page_check
          check (page in ('privacy','terms','refund'));
      end if;
    end $$;
    create table if not exists site_content_revisions (
      id bigserial primary key,
      locale text not null check(locale in ('en','tr')),
      hero_title text not null check(length(hero_title) between 1 and 160),
      hero_subtitle text not null check(length(hero_subtitle) between 1 and 500),
      state text not null default 'draft' check(state in ('draft','published')),
      created_by uuid references users(id) on delete set null,
      created_at timestamptz not null default now()
    );
    alter table site_content_revisions add column if not exists overrides jsonb not null default '{}'::jsonb;
    alter table site_content_revisions add column if not exists seo_title text not null default '';
    alter table site_content_revisions add column if not exists seo_description text not null default '';
    create unique index if not exists site_content_one_published_per_locale
      on site_content_revisions(locale) where state='published';
    create table if not exists site_media_assets (
      id uuid primary key default gen_random_uuid(),
      alt_text text not null check (length(alt_text) between 1 and 180),
      content_type text not null check (content_type in ('image/png','image/webp')),
      content bytea not null,
      uploaded_by uuid references users(id) on delete set null,
      created_at timestamptz not null default now()
    );
    create index if not exists site_media_assets_created_idx on site_media_assets(created_at desc);
    create table if not exists platform_brand_assets (
      kind text primary key check(kind in ('logo_light','logo_dark','favicon')),
      content_type text not null check(content_type in ('image/png','image/webp')),
      content bytea not null,
      uploaded_by uuid references users(id) on delete set null,
      updated_at timestamptz not null default now()
    );
    create table if not exists organization_quota_overrides (
      organization_id uuid primary key references organizations(id) on delete cascade,
      limits jsonb not null default '{}'::jsonb,
      updated_by uuid references users(id) on delete set null,
      updated_at timestamptz not null default now()
    );
    create table if not exists platform_administrators (
      user_id uuid primary key references users(id) on delete cascade,
      granted_at timestamptz not null default now(),
      granted_by text not null,
      revoked_at timestamptz
    );
    create table if not exists platform_incident_acknowledgements (
      fingerprint text primary key check (length(fingerprint) between 3 and 240),
      acknowledged_by uuid references users(id) on delete set null,
      acknowledged_at timestamptz not null default now()
    );
    -- Platform switches a super admin flips in the console (no redeploy).
    create table if not exists platform_settings (
      key text primary key,
      value jsonb not null,
      updated_by uuid references users(id) on delete set null,
      updated_at timestamptz not null default now()
    );

    create table if not exists platform_admin_audit (
      id bigserial primary key,
      actor_user_id uuid references users(id) on delete set null,
      action text not null,
      detail text not null,
      created_at timestamptz not null default now()
    );

    create table if not exists browser_sessions (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references users(id) on delete cascade,
      organization_id uuid not null references organizations(id) on delete cascade,
      token_hash text not null unique,
      csrf_hash text not null,
      expires_at timestamptz not null,
      last_seen_at timestamptz not null default now(),
      revoked_at timestamptz,
      created_at timestamptz not null default now()
    );
    create index if not exists browser_sessions_user_idx on browser_sessions(user_id);
    create index if not exists browser_sessions_expiry_idx on browser_sessions(expires_at);

    create table if not exists oauth_clients (
      client_id text primary key,
      client_name text not null,
      redirect_uris jsonb not null,
      created_at timestamptz not null default now()
    );
    create table if not exists oauth_codes (
      code_hash text primary key,
      client_id text not null references oauth_clients(client_id) on delete cascade,
      user_id uuid not null references users(id) on delete cascade,
      organization_id uuid not null references organizations(id) on delete cascade,
      session_id uuid not null references browser_sessions(id) on delete cascade,
      redirect_uri text not null,
      code_challenge text not null,
      resource text not null,
      scope text not null,
      expires_at timestamptz not null
    );
    create index if not exists oauth_codes_expiry_idx on oauth_codes(expires_at);
    -- The profile chosen on the consent page travels with the code to the connection.
    alter table oauth_codes add column if not exists profile text not null default 'managed'
      check (profile in ('read_only','managed','trusted'));
    create table if not exists oauth_sessions (
      id uuid primary key default gen_random_uuid(),
      client_id text not null references oauth_clients(client_id) on delete cascade,
      user_id uuid not null references users(id) on delete cascade,
      organization_id uuid not null references organizations(id) on delete cascade,
      resource text not null,
      scope text not null,
      access_hash text not null unique,
      refresh_hash text not null unique,
      access_expires_at timestamptz not null,
      refresh_expires_at timestamptz not null,
      revoked_at timestamptz,
      created_at timestamptz not null default now()
    );
    create index if not exists oauth_sessions_user_idx on oauth_sessions(user_id);
    -- Connection profile (docs/marketplace/MARKETPLACE_RELEASE_V1_PLAN.md §4): a ceiling an
    -- OAuth connection puts on top of the devices' own AI permissions. Rows that
    -- existed before profiles keep today's behaviour (trusted); new connections
    -- start managed. Re-running this block is harmless: the column already exists.
    alter table oauth_sessions add column if not exists profile text not null default 'trusted'
      check (profile in ('read_only','managed','trusted'));
    alter table oauth_sessions alter column profile set default 'managed';
    -- "Bağlı yapay zekâ uygulamaları" page: when the connection was last used (updated at most every 5 minutes).
    alter table oauth_sessions add column if not exists last_used_at timestamptz;
    create index if not exists oauth_sessions_expiry_idx on oauth_sessions(refresh_expires_at);

    create table if not exists invitations (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations(id) on delete cascade,
      email text not null,
      role text not null check (role in ('viewer','operator','admin','owner')),
      token_hash text not null unique,
      created_by text not null,
      expires_at timestamptz not null,
      accepted_at timestamptz,
      revoked_at timestamptz,
      created_at timestamptz not null default now()
    );
    create index if not exists invitations_org_idx on invitations(organization_id,created_at desc);
    create index if not exists invitations_email_idx on invitations(lower(email));
    create index if not exists invitations_expiry_idx on invitations(expires_at);

    create table if not exists api_tokens (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations(id) on delete cascade,
      name text not null,
      role text not null check (role in ('viewer','operator','admin','owner')),
      token_hash text not null unique,
      created_by text not null,
      last_used_at timestamptz,
      revoked_at timestamptz,
      created_at timestamptz not null default now()
    );
    create index if not exists api_tokens_org_idx on api_tokens(organization_id);

    create table if not exists devices (
      id uuid primary key,
      organization_id uuid not null references organizations(id) on delete cascade,
      name text not null,
      hostname text not null default '',
      platform text not null default '',
      token_hash text not null,
      capabilities jsonb not null default '[]'::jsonb,
      agent_version text not null default '',
      last_seen_at timestamptz,
      created_at timestamptz not null default now(),
      revoked_at timestamptz
    );
    create index if not exists devices_org_idx on devices(organization_id);

    alter table devices add column if not exists assigned_relay_id text;
    alter table devices add column if not exists connected_relay_id text;
    alter table devices add column if not exists relay_last_seen_at timestamptz;
    -- Per-device trust level for HIGH-risk AI operations (owner-chosen):
    -- strict = always approve, standard = allowlist + approve, full = no
    -- per-call approval (optionally until trust_full_until).
    alter table devices add column if not exists trust_level text not null default 'standard';
    alter table devices add column if not exists trust_full_until timestamptz;
    do $$ begin
      if not exists (select 1 from pg_constraint where conname='devices_trust_level_check') then
        alter table devices add constraint devices_trust_level_check check (trust_level in ('strict','standard','full'));
      end if;
    end $$;
    -- AI permissions (docs/AI_PERMISSIONS.md): run_as=root only when the
    -- agent reports root_capable (the machine owner ran install-linux.sh
    -- --allow-root); the safety net hard-denies a short catastrophic list
    -- (safety-net.ts) whatever the trust level, power commands included
    -- unless safety_net_allow_power.
    alter table devices add column if not exists run_as text not null default 'user';
    alter table devices add column if not exists root_capable boolean not null default false;
    alter table devices add column if not exists safety_net boolean not null default true;
    alter table devices add column if not exists safety_net_allow_power boolean not null default false;
    -- Remote agent update asked from an app; cleared when the device reconnects with a new version.
    alter table devices add column if not exists update_requested_at timestamptz;
    -- Its progress for the apps' progress bar (device-update.ts).
    alter table devices add column if not exists update_stage text;
    alter table devices add column if not exists update_percent integer;
    alter table devices add column if not exists update_message text;
    alter table devices add column if not exists update_started_at timestamptz;
    alter table devices add column if not exists update_progress_at timestamptz;
    alter table devices add column if not exists update_from_version text;
    -- Microsoft Store copies: the Store, not the GitHub release, says whether an update exists.
    alter table devices add column if not exists app_store boolean not null default false;
    alter table devices add column if not exists store_update_available boolean;
    alter table devices add column if not exists store_checked_at timestamptz;
    do $$ begin
      if not exists (select 1 from pg_constraint where conname='devices_run_as_check') then
        alter table devices add constraint devices_run_as_check check (run_as in ('user','root'));
      end if;
    end $$;

    create index if not exists devices_assigned_relay_idx
      on devices(assigned_relay_id)
      where assigned_relay_id is not null and revoked_at is null;
    create index if not exists devices_connected_relay_idx
      on devices(connected_relay_id,relay_last_seen_at)
      where connected_relay_id is not null and revoked_at is null;

    create table if not exists pairing_codes (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations(id) on delete cascade,
      code_hash text not null unique,
      expires_at timestamptz not null,
      used_at timestamptz,
      created_at timestamptz not null default now()
    );

    create table if not exists device_link_requests (
      id uuid primary key,
      secret_hash text not null,
      organization_id uuid references organizations(id) on delete cascade,
      approved_by uuid references users(id) on delete set null,
      approved_at timestamptz,
      consumed_at timestamptz,
      expires_at timestamptz not null,
      created_at timestamptz not null default now()
    );
    create index if not exists device_link_requests_expiry_idx on device_link_requests(expires_at);

    -- Management Center (desktop tray app): signed in through the browser,
    -- holds a revocable token that only reaches approvals, autonomous mode
    -- and the device list, never MCP tools.
    create table if not exists center_link_requests (
      id uuid primary key,
      secret_hash text not null,
      name text not null,
      organization_id uuid references organizations(id) on delete cascade,
      approved_by uuid references users(id) on delete cascade,
      approved_at timestamptz,
      consumed_at timestamptz,
      expires_at timestamptz not null,
      created_at timestamptz not null default now()
    );
    create index if not exists center_link_requests_expiry_idx on center_link_requests(expires_at);
    create table if not exists management_centers (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations(id) on delete cascade,
      user_id uuid not null references users(id) on delete cascade,
      name text not null,
      token_hash text not null unique,
      created_at timestamptz not null default now(),
      last_seen_at timestamptz,
      revoked_at timestamptz
    );
    create index if not exists management_centers_org_idx on management_centers(organization_id);
    -- Which kind of computer a Management Center runs on (macos/windows), so
    -- the others can say where a request was decided.
    alter table center_link_requests add column if not exists platform text;
    alter table management_centers add column if not exists platform text;

    create table if not exists approvals (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations(id) on delete cascade,
      device_id uuid not null references devices(id) on delete cascade,
      action text not null,
      nonce text not null unique,
      expires_at timestamptz not null,
      consumed_at timestamptz,
      created_at timestamptz not null default now()
    );
    alter table approvals add column if not exists consumed_at timestamptz;

    create table if not exists approval_requests (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations(id) on delete cascade,
      device_id uuid not null references devices(id) on delete cascade,
      requested_by text not null,
      action_kind text not null,
      action jsonb not null,
      status text not null default 'pending'
        check (status in ('pending','approved','denied','consumed','expired')),
      expires_at timestamptz not null,
      decided_by text,
      decided_at timestamptz,
      consumed_at timestamptz,
      created_at timestamptz not null default now()
    );
    create index if not exists approval_requests_org_status_idx
      on approval_requests(organization_id,status,created_at desc);
    -- The Management Center that decided a request (null: the web panel).
    alter table approval_requests add column if not exists decided_center_id uuid
      references management_centers(id) on delete set null;

    -- Hybrid Access H3 (docs/HYBRID_ACCESS.md): saved SSH hosts shared with
    -- remote AI through the owner's own computer (the app is the connector).
    -- Only a name, the preset and sudo mode are published; never an address,
    -- user or credential. Calls are queued for that computer and fail closed
    -- when it does not pick them up; answered calls are deleted.
    alter table management_centers add column if not exists connector_seen_at timestamptz;
    create table if not exists connector_targets (
      organization_id uuid not null references organizations(id) on delete cascade,
      center_id uuid not null references management_centers(id) on delete cascade,
      host_id text not null check (length(host_id) between 1 and 200),
      target_id text not null,
      name text not null check (length(name) between 1 and 200),
      preset text not null check (preset in ('readonly','approval')),
      sudo text not null check (sudo in ('never','sudoers')),
      updated_at timestamptz not null default now(),
      primary key (center_id,host_id)
    );
    create unique index if not exists connector_targets_target_uidx on connector_targets(organization_id,target_id);
    create table if not exists connector_calls (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations(id) on delete cascade,
      center_id uuid not null references management_centers(id) on delete cascade,
      host_id text not null,
      target_id text not null,
      tool text not null,
      args jsonb not null,
      approved boolean not null default false,
      client text not null,
      status text not null default 'queued' check (status in ('queued','running','done')),
      result jsonb,
      claim_by timestamptz not null,
      deadline timestamptz not null,
      claimed_at timestamptz,
      finished_at timestamptz,
      created_at timestamptz not null default now()
    );
    create index if not exists connector_calls_queued_idx on connector_calls(center_id,created_at)
      where status='queued';
    -- Approvals of SSH target operations: bound to the computer and target
    -- instead of an agent device.
    alter table approval_requests alter column device_id drop not null;
    alter table approval_requests add column if not exists center_id uuid
      references management_centers(id) on delete cascade;
    alter table approval_requests add column if not exists target_id text;
    alter table approval_requests add column if not exists target_label text;
    -- AI permissions of SSH targets (docs/AI_PERMISSIONS.md), per computer
    -- and host like the target itself: unsharing a host drops them, sharing
    -- it again starts at standard / user / safety net on. run_as=root only
    -- while the computer reports sudo 'sudoers' for that host.
    alter table connector_targets add column if not exists trust_level text not null default 'standard';
    alter table connector_targets add column if not exists trust_full_until timestamptz;
    alter table connector_targets add column if not exists run_as text not null default 'user';
    alter table connector_targets add column if not exists safety_net boolean not null default true;
    alter table connector_targets add column if not exists safety_net_allow_power boolean not null default false;
    do $$ begin
      if not exists (select 1 from pg_constraint where conname='connector_targets_trust_level_check') then
        alter table connector_targets add constraint connector_targets_trust_level_check check (trust_level in ('strict','standard','full'));
      end if;
      if not exists (select 1 from pg_constraint where conname='connector_targets_run_as_check') then
        alter table connector_targets add constraint connector_targets_run_as_check check (run_as in ('user','root'));
      end if;
    end $$;
    create table if not exists connector_target_command_allowlist (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations(id) on delete cascade,
      center_id uuid not null,
      host_id text not null,
      pattern text not null check (length(pattern) between 1 and 512),
      created_by text not null,
      created_at timestamptz not null default now(),
      unique (center_id, host_id, pattern),
      foreign key (center_id, host_id) references connector_targets(center_id, host_id) on delete cascade
    );
    create table if not exists device_command_allowlist (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations(id) on delete cascade,
      device_id uuid not null references devices(id) on delete cascade,
      pattern text not null check (length(pattern) between 1 and 512),
      created_by text not null,
      created_at timestamptz not null default now(),
      unique (device_id, pattern)
    );

    create table if not exists billing_plans (
      key text primary key,
      name text not null,
      max_devices integer check (max_devices is null or max_devices>=0),
      max_members integer check (max_members is null or max_members>=0),
      max_api_tokens integer check (max_api_tokens is null or max_api_tokens>=0),
      metadata jsonb not null default '{}'::jsonb,
      active boolean not null default true,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );

    create table if not exists organization_subscriptions (
      organization_id uuid primary key references organizations(id) on delete cascade,
      plan_key text not null references billing_plans(key),
      status text not null
        check (status in ('trialing','active','past_due','paused','canceled')),
      provider text,
      external_customer_id text,
      external_subscription_id text,
      current_period_end timestamptz,
      cancel_at_period_end boolean not null default false,
      provider_event_at timestamptz,
      provider_event_id text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create unique index if not exists organization_subscriptions_provider_uidx
      on organization_subscriptions(provider,external_subscription_id)
      where provider is not null and external_subscription_id is not null;

    alter table organization_subscriptions
      add column if not exists provider_event_at timestamptz;
    alter table organization_subscriptions
      add column if not exists provider_event_id text;

    -- Support requests are never themselves Paddle transactions or proof of a refund.
    create table if not exists billing_support_requests (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations(id) on delete cascade,
      requested_by uuid not null references users(id) on delete restrict,
      type text not null check (type in ('cancellation','refund')),
      message text not null check (length(message) between 5 and 2000),
      status text not null default 'pending'
        check (status in ('pending','in_review','closed')),
      resolution_note text not null default '',
      reviewed_by uuid references users(id) on delete set null,
      reviewed_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create unique index if not exists billing_support_one_open_request
      on billing_support_requests(organization_id,type) where status<>'closed';
    create index if not exists billing_support_requests_created_idx
      on billing_support_requests(created_at desc);
    -- Checkout intents bind Paddle-created transaction IDs to authenticated
    -- workspaces. Webhooks may never provision from untrusted browser metadata.
    create table if not exists paddle_checkout_intents (
      transaction_id text primary key,
      organization_id uuid not null references organizations(id) on delete cascade,
      plan_key text not null references billing_plans(key),
      price_id text not null,
      created_at timestamptz not null default now()
    );
    create index if not exists paddle_checkout_intents_org_idx
      on paddle_checkout_intents(organization_id,created_at desc);

    alter table organization_subscriptions drop constraint if exists organization_subscriptions_status_check;
    alter table organization_subscriptions add constraint organization_subscriptions_status_check
      check (status in ('trialing','active','past_due','paused','canceled'));

    create table if not exists billing_events (
      id bigserial primary key,
      provider text not null,
      event_id text not null,
      event_type text not null,
      organization_id uuid not null references organizations(id) on delete cascade,
      payload_hash text not null,
      normalized_event jsonb not null,
      disposition text not null default 'received'
        check (disposition in ('received','applied','stale','provider_mismatch','order_conflict')),
      created_at timestamptz not null default now(),
      unique(provider,event_id)
    );
    create index if not exists billing_events_org_idx
      on billing_events(organization_id,created_at desc);

    alter table billing_events
      add column if not exists disposition text not null default 'received';

    alter table billing_events
      drop constraint if exists billing_events_disposition_check;
    alter table billing_events
      add constraint billing_events_disposition_check
      check (disposition in ('received','applied','stale','provider_mismatch','order_conflict'));

    -- Search liveness is per Gateway process, not per user's MCP connection.
    -- A crashed Gateway expires naturally without retaining a false running claim.
    create table if not exists search_gateway_instances (
      id uuid primary key,
      last_heartbeat_at timestamptz not null default now()
    );

    create table if not exists search_sessions (
      id uuid primary key,
      organization_id uuid not null references organizations(id) on delete cascade,
      actor text not null,
      device_id uuid not null references devices(id) on delete cascade,
      path text not null,
      query text not null,
      search_type text not null check (search_type in ('files','content')),
      status text not null check (status in ('running','completed','error','stopped')),
      origin_instance uuid not null,
      -- Counts physical requests even after stop_search until native settlement.
      native_inflight boolean not null default true,
      paused boolean not null default false,
      checkpoint jsonb,
      progress_sequence integer not null default 0,
      scanned_entries bigint not null default 0,
      scanned_bytes bigint not null default 0,
      items jsonb not null default '[]'::jsonb,
      truncated boolean not null default false,
      timed_out boolean not null default false,
      error_code text,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null default (now()+interval '5 minutes')
    );
    create index if not exists search_sessions_scope_idx
      on search_sessions(organization_id,actor,device_id,created_at desc);
    create index if not exists search_sessions_expiry_idx on search_sessions(expires_at);
    -- Existing installations may lack native_inflight. A conservative default
    -- prevents a rolling deployment from under-counting legacy native scans.
    alter table search_sessions
      add column if not exists native_inflight boolean not null default true;
    alter table search_sessions
      add column if not exists paused boolean not null default false;
    alter table search_sessions
      add column if not exists checkpoint jsonb;
    alter table search_sessions
      add column if not exists progress_sequence integer not null default 0;
    alter table search_sessions
      add column if not exists scanned_entries bigint not null default 0;
    alter table search_sessions
      add column if not exists scanned_bytes bigint not null default 0;
    update search_sessions set native_inflight=false
      where status in ('completed','error') and native_inflight;

    create table if not exists audit_logs (
      id bigserial primary key,
      organization_id uuid references organizations(id) on delete set null,
      actor text not null,
      device_id uuid,
      tool text not null,
      risk text not null,
      outcome text not null,
      detail text not null default '',
      created_at timestamptz not null default now()
    );
    create index if not exists audit_logs_created_idx on audit_logs(created_at desc);
    -- Which AI connection made an MCP call: "oauth:<session id>:<client kind>:<profile>" (MR-10).
    alter table audit_logs add column if not exists via text;
    -- Monthly tool-call quota: counted per workspace on every MCP call.
    create index if not exists audit_logs_org_created_idx on audit_logs(organization_id,created_at desc);

    -- A20: each user's host library for the apps, end-to-end encrypted on
    -- the device (the server keeps an opaque envelope and a revision used to
    -- detect concurrent writes; it can never read the library).
    create table if not exists library_sync (
      user_id uuid primary key references users(id) on delete cascade,
      organization_id uuid not null references organizations(id) on delete cascade,
      revision bigint not null default 0,
      envelope text not null,
      updated_at timestamptz not null default now()
    );

    -- A22: the team's shared host library, end-to-end encrypted with a team
    -- key. Each app (Management Center) publishes a public key; a member who
    -- already has the team key wraps it for the others. The server stores
    -- only public keys, wrapped keys and the encrypted library.
    create table if not exists team_member_keys (
      center_id uuid primary key references management_centers(id) on delete cascade,
      organization_id uuid not null references organizations(id) on delete cascade,
      user_id uuid not null references users(id) on delete cascade,
      public_key text not null,
      wrapped_key text,
      updated_at timestamptz not null default now()
    );
    create index if not exists team_member_keys_org_idx on team_member_keys(organization_id);
    -- Mobile: the phone's push token (FCM on Android, APNs on iOS). A push
    -- carries only an approval id; the phone reads the request itself.
    create table if not exists center_push_tokens (
      center_id uuid primary key references management_centers(id) on delete cascade,
      provider text not null check (provider in ('fcm','apns')),
      token text not null unique,
      updated_at timestamptz not null default now()
    );
    create table if not exists team_library (
      organization_id uuid primary key references organizations(id) on delete cascade,
      revision bigint not null default 0,
      envelope text not null,
      updated_at timestamptz not null default now()
    );

    -- S3: errors the apps hit, reported by the app itself (message and
    -- stack only, user folder names removed on the device and again here),
    -- so problems are seen and fixed without asking the user for logs.
    create table if not exists app_error_reports (
      id bigserial primary key,
      organization_id uuid not null references organizations(id) on delete cascade,
      center_id uuid references management_centers(id) on delete set null,
      platform text not null,
      build text not null,
      message text not null,
      detail text not null,
      created_at timestamptz not null default now()
    );
    create index if not exists app_error_reports_org_idx on app_error_reports(organization_id,created_at desc);
    -- Kinds of app error across all organizations (app-error-alerts.ts): the
    -- first report of a new fingerprint e-mails the platform super admins.
    alter table app_error_reports add column if not exists fingerprint text;
    create table if not exists app_error_kinds (
      fingerprint text primary key,
      platform text not null,
      error_type text not null,
      first_build text not null,
      last_build text not null,
      message text not null,
      report_count bigint not null default 1,
      first_seen_at timestamptz not null default now(),
      last_seen_at timestamptz not null default now(),
      alert text check (alert in ('mail','summary','suppressed','off')),
      alerted_at timestamptz
    );
    create index if not exists app_error_kinds_alerted_idx on app_error_kinds(alerted_at desc);

    -- Marketing: in-app messages and surveys (satisfaction, NPS, news, tips),
    -- shown once per user in the apps and the web dashboard.
    create table if not exists marketing_campaigns (
      id uuid primary key default gen_random_uuid(),
      kind text not null check (kind in ('csat','nps','announcement','tip')),
      title text not null,
      body text not null default '',
      cta_label text,
      cta_url text,
      audience jsonb not null default '{}'::jsonb,
      status text not null default 'draft' check (status in ('draft','active','ended')),
      starts_at timestamptz,
      ends_at timestamptz,
      created_by uuid references users(id) on delete set null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create table if not exists marketing_responses (
      campaign_id uuid not null references marketing_campaigns(id) on delete cascade,
      user_id uuid not null references users(id) on delete cascade,
      platform text not null default 'web',
      action text not null check (action in ('shown','answered','dismissed','clicked')),
      score smallint,
      comment text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      primary key (campaign_id,user_id)
    );

    -- Marketing: email campaigns, sent only to people who opted in.
    alter table users add column if not exists marketing_opt_in boolean not null default false;
    alter table users add column if not exists marketing_opt_in_at timestamptz;
    alter table users add column if not exists marketing_opt_out_at timestamptz;
    -- Console user list: country (Cloudflare code, no IP) and browser language.
    alter table users add column if not exists signup_country text;
    alter table users add column if not exists last_country text;
    alter table users add column if not exists language text;
    alter table pending_signups add column if not exists marketing_opt_in boolean not null default false;
    create table if not exists marketing_emails (
      id uuid primary key default gen_random_uuid(),
      subject text not null,
      body text not null,
      audience jsonb not null default '{}'::jsonb,
      status text not null default 'draft' check (status in ('draft','sent')),
      sent_at timestamptz,
      created_by uuid references users(id) on delete set null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create table if not exists marketing_email_recipients (
      email_id uuid not null references marketing_emails(id) on delete cascade,
      user_id uuid not null references users(id) on delete cascade,
      queued_at timestamptz not null default now(),
      primary key (email_id,user_id)
    );

    -- WECOMMANDER's own scheduled tasks (docs/SCHEDULED_TASKS.md): run by the
    -- gateway on an agent device, or queued for the owner's desktop app for a
    -- saved SSH host. The owner's creation of the task is the approval.
    create table if not exists scheduled_tasks (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations(id) on delete cascade,
      name text not null check (length(name) between 1 and 80),
      description text not null default '' check (length(description) <= 500),
      target_kind text not null check (target_kind in ('device','ssh')),
      device_id uuid references devices(id) on delete cascade,
      center_id uuid references management_centers(id) on delete cascade,
      host_id text check (host_id is null or length(host_id) between 1 and 200),
      host_label text check (host_label is null or length(host_label) between 1 and 200),
      command text not null check (length(command) between 1 and 4000),
      schedule jsonb not null,
      timezone text not null,
      enabled boolean not null default true,
      timeout_sec integer not null default 600 check (timeout_sec between 10 and 3600),
      notify text not null default 'failure' check (notify in ('failure','always','never')),
      created_by text not null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      next_run_at timestamptz,
      check ((target_kind='device' and device_id is not null and center_id is null)
          or (target_kind='ssh' and center_id is not null and host_id is not null and host_label is not null and device_id is null))
    );
    create index if not exists scheduled_tasks_org_idx on scheduled_tasks(organization_id,created_at);
    create index if not exists scheduled_tasks_due_idx on scheduled_tasks(next_run_at)
      where enabled and next_run_at is not null;
    create table if not exists scheduled_task_runs (
      id uuid primary key default gen_random_uuid(),
      task_id uuid not null references scheduled_tasks(id) on delete cascade,
      organization_id uuid not null references organizations(id) on delete cascade,
      scheduled_for timestamptz not null,
      started_at timestamptz,
      finished_at timestamptz,
      status text not null
        check (status in ('queued','running','succeeded','failed','missed','skipped','cancelled')),
      exit_code integer,
      output text,
      runner text not null check (runner in ('agent','center')),
      trigger text not null check (trigger in ('schedule','manual')),
      error text,
      command text not null,
      center_id uuid references management_centers(id) on delete set null,
      agent_task_id text,
      lease_owner text,
      lease_until timestamptz,
      created_at timestamptz not null default now()
    );
    create index if not exists scheduled_task_runs_task_idx on scheduled_task_runs(task_id,created_at desc);
    create index if not exists scheduled_task_runs_org_idx on scheduled_task_runs(organization_id,created_at desc);
    create index if not exists scheduled_task_runs_open_idx on scheduled_task_runs(runner,status,lease_until)
      where status in ('queued','running');
    create index if not exists scheduled_task_runs_center_idx on scheduled_task_runs(center_id,status)
      where status='queued';
    -- One scheduled run per due time, even with several gateway instances.
    create unique index if not exists scheduled_task_runs_due_uidx on scheduled_task_runs(task_id,scheduled_for)
      where trigger='schedule';
    -- Sandboxes (test environments, docs/WECOMMANDER_SANDBOX_P0.md): the
    -- gateway's record of what wecommander-sandboxd made on a device. The id
    -- is sandboxd's. autonomy 'inside_sandbox' lets AI run commands inside
    -- that sandbox without a per-call approval; only a person sets it, in an app.
    create table if not exists sandboxes (
      id uuid primary key,
      organization_id uuid not null references organizations(id) on delete cascade,
      device_id uuid not null references devices(id) on delete cascade,
      name text not null check (length(name) between 1 and 80),
      image text not null check (length(image) between 1 and 40),
      storage_root text not null check (length(storage_root) between 1 and 4096),
      disk_gb integer not null check (disk_gb between 1 and 500),
      autonomy text not null default 'ask' check (autonomy in ('ask','inside_sandbox')),
      created_by text not null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create index if not exists sandboxes_org_idx on sandboxes(organization_id,created_at);
    create index if not exists sandboxes_device_idx on sandboxes(device_id);
    -- Growth (console): daily aggregate counters only. No IP addresses, user
    -- agents, cookies or per-visitor identifiers are ever stored here.
    create table if not exists analytics_daily (
      day date not null,
      kind text not null,
      key text not null,
      count bigint not null default 0,
      primary key (day,kind,key)
    );
    create index if not exists analytics_daily_kind_day_idx on analytics_daily(kind,day);
    -- One row per desktop app (Management Center) and day it called /api/center/me.
    create table if not exists center_daily (
      day date not null,
      center_id uuid not null,
      platform text,
      app_version text,
      language text,
      primary key (day,center_id)
    );
    -- Which AI client an OAuth client is (claude, chatgpt, cursor, vscode, windsurf, other).
    alter table oauth_clients add column if not exists client_kind text;
    -- MR-08: clients identified by a metadata document URL; refetched after this time.
    alter table oauth_clients add column if not exists metadata_expires_at timestamptz;
    -- AI app / plugin directories and our submission status, edited in the console.
    create table if not exists growth_directories (
      key text primary key,
      status text not null default 'not_submitted'
        check (status in ('not_submitted','submitted','listed','rejected')),
      submitted_at date,
      listing_url text,
      note text not null default '',
      updated_at timestamptz not null default now(),
      updated_by uuid references users(id) on delete set null
    );
    insert into growth_directories(key,status,listing_url,note) values
      ('mcp_registry','listed','https://registry.modelcontextprotocol.io/v0/servers?search=app.wecommander/wecommander','Published by the gateway as app.wecommander/wecommander.')
      on conflict (key) do nothing;

    -- Partner (affiliate) program: see plans/AFFILIATE_PROGRAM_PLAN.md and affiliates.ts.
    create table if not exists affiliates (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null unique references users(id) on delete restrict,
      code text not null unique check (code ~ '^[a-z0-9][a-z0-9-]{2,31}$'),
      status text not null default 'pending'
        check (status in ('pending','active','suspended','rejected')),
      commission_bps integer not null default 3000 check (commission_bps between 0 and 10000),
      commission_months integer not null default 12 check (commission_months between 1 and 120),
      payout_method text check (payout_method in ('paypal','payoneer','wise')),
      payout_email text check (payout_email is null or length(payout_email) <= 320),
      application jsonb not null default '{}'::jsonb,
      admin_note text not null default '',
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      approved_at timestamptz
    );
    create index if not exists affiliates_status_idx on affiliates(status,created_at desc);
    -- The partner a workspace came from (first touch, never changed by a later link).
    create table if not exists affiliate_referrals (
      organization_id uuid primary key references organizations(id) on delete cascade,
      affiliate_id uuid not null references affiliates(id) on delete restrict,
      source text not null default 'link' check (source in ('link','code','manual')),
      attributed_at timestamptz not null default now(),
      first_paid_at timestamptz
    );
    create index if not exists affiliate_referrals_affiliate_idx on affiliate_referrals(affiliate_id,attributed_at desc);
    alter table pending_signups add column if not exists affiliate_code text;
    -- Payouts made outside Paddle (PayPal / Payoneer / Wise), recorded by an admin.
    create table if not exists affiliate_payouts (
      id uuid primary key default gen_random_uuid(),
      affiliate_id uuid not null references affiliates(id) on delete restrict,
      currency text not null check (currency ~ '^[A-Z]{3}$'),
      amount_cents bigint not null check (amount_cents > 0),
      method text not null,
      destination text not null,
      status text not null default 'draft' check (status in ('draft','sent')),
      external_reference text not null default '',
      created_by uuid references users(id) on delete set null,
      created_at timestamptz not null default now(),
      sent_at timestamptz
    );
    create index if not exists affiliate_payouts_affiliate_idx on affiliate_payouts(affiliate_id,created_at desc);
    -- Ledger: one commission per Paddle transaction and one entry per approved
    -- Paddle adjustment (refund, credit, chargeback; negative) or reversal
    -- (positive). An entry is paid once it belongs to a payout; a negative
    -- balance simply carries over to the next payout.
    create table if not exists affiliate_ledger (
      id bigserial primary key,
      affiliate_id uuid not null references affiliates(id) on delete restrict,
      organization_id uuid references organizations(id) on delete set null,
      kind text not null check (kind in ('commission','adjustment','manual')),
      source_id text not null unique,
      transaction_id text,
      currency text not null check (currency ~ '^[A-Z]{3}$'),
      base_cents bigint not null default 0,
      commission_bps integer not null default 0,
      amount_cents bigint not null,
      occurred_at timestamptz not null,
      available_at timestamptz not null,
      payout_id uuid references affiliate_payouts(id) on delete set null,
      note text not null default '',
      created_at timestamptz not null default now()
    );
    create index if not exists affiliate_ledger_open_idx on affiliate_ledger(affiliate_id,currency) where payout_id is null;
    create index if not exists affiliate_ledger_transaction_idx on affiliate_ledger(transaction_id);

    -- P3 server-side alerts (alert-sampler.ts, alerts.ts). The gateway samples
    -- every device once a minute; raw samples are kept 7 days (longer history
    -- and rollups are P5). One open event per target, rule and subject.
    create table if not exists device_metric_samples (
      id bigserial primary key,
      organization_id uuid not null references organizations(id) on delete cascade,
      device_id uuid references devices(id) on delete cascade,
      ssh_target_id text,
      at timestamptz not null default now(),
      online boolean not null,
      cpu double precision,
      mem double precision,
      disk double precision,
      disk_mount text,
      load1 double precision,
      swap double precision,
      check ((device_id is null) <> (ssh_target_id is null))
    );
    create index if not exists device_metric_samples_device_idx
      on device_metric_samples(device_id,at desc) where device_id is not null;
    create index if not exists device_metric_samples_ssh_idx
      on device_metric_samples(ssh_target_id,at desc) where ssh_target_id is not null;
    create index if not exists device_metric_samples_at_idx on device_metric_samples(at);
    -- P5d: GPU and CPU temperatures per sample (null: no GPU, not read, or an older agent).
    alter table device_metric_samples add column if not exists gpu_temp_max double precision;
    alter table device_metric_samples add column if not exists gpu_util_max double precision;
    alter table device_metric_samples add column if not exists gpu_mem_pct double precision;
    alter table device_metric_samples add column if not exists cpu_temp double precision;
    -- P5e (INF-15, metric-history.ts): hourly and daily rollups of the samples
    -- ('1h' kept 90 days, '1d' 400 days); averages and maxima over online samples.
    create table if not exists device_metric_rollups (
      id bigserial primary key,
      organization_id uuid not null references organizations(id) on delete cascade,
      device_id uuid references devices(id) on delete cascade,
      ssh_target_id text,
      resolution text not null check (resolution in ('1h','1d')),
      bucket timestamptz not null,
      samples int not null default 0,
      online_samples int not null default 0,
      cpu_avg double precision,
      cpu_max double precision,
      mem_avg double precision,
      mem_max double precision,
      disk_max double precision,
      load1_avg double precision,
      load1_max double precision,
      swap_max double precision,
      gpu_temp_max double precision,
      gpu_util_avg double precision,
      gpu_util_max double precision,
      gpu_mem_max double precision,
      cpu_temp_avg double precision,
      cpu_temp_max double precision,
      check ((device_id is null) <> (ssh_target_id is null))
    );
    create unique index if not exists device_metric_rollups_device_uidx
      on device_metric_rollups(device_id,resolution,bucket) where device_id is not null;
    create unique index if not exists device_metric_rollups_ssh_uidx
      on device_metric_rollups(organization_id,ssh_target_id,resolution,bucket) where ssh_target_id is not null;
    create index if not exists device_metric_rollups_bucket_idx on device_metric_rollups(resolution,bucket);
    create table if not exists alert_events (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations(id) on delete cascade,
      device_id uuid references devices(id) on delete cascade,
      ssh_target_id text,
      rule text not null,
      subject text not null default '',
      severity text not null check (severity in ('warning','critical')),
      state text not null default 'open' check (state in ('open','acknowledged','resolved')),
      opened_at timestamptz not null default now(),
      acknowledged_at timestamptz,
      acknowledged_by text,
      resolved_at timestamptz,
      value double precision,
      message text not null default '',
      last_notified_at timestamptz,
      notified_state text,
      updated_at timestamptz not null default now(),
      check ((device_id is null) <> (ssh_target_id is null))
    );
    create unique index if not exists alert_events_open_uidx
      on alert_events(organization_id,(coalesce(device_id::text,'')),(coalesce(ssh_target_id,'')),rule,subject)
      where state <> 'resolved';
    create index if not exists alert_events_org_updated_idx on alert_events(organization_id,updated_at desc);
    create index if not exists alert_events_org_opened_idx on alert_events(organization_id,opened_at desc);
    create index if not exists alert_events_resolved_idx on alert_events(resolved_at) where state='resolved';
    create table if not exists alert_rule_overrides (
      organization_id uuid not null references organizations(id) on delete cascade,
      device_id uuid references devices(id) on delete cascade,
      ssh_target_id text,
      rule text not null,
      enabled boolean,
      threshold double precision,
      clear_below double precision,
      samples integer,
      updated_by text not null,
      updated_at timestamptz not null default now(),
      check (not (device_id is not null and ssh_target_id is not null))
    );
    create unique index if not exists alert_rule_overrides_scope_uidx
      on alert_rule_overrides(organization_id,(coalesce(device_id::text,'')),(coalesce(ssh_target_id,'')),rule);
    create table if not exists alert_mutes (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations(id) on delete cascade,
      device_id uuid references devices(id) on delete cascade,
      ssh_target_id text,
      until timestamptz not null,
      created_by text not null,
      created_at timestamptz not null default now(),
      check (not (device_id is not null and ssh_target_id is not null))
    );
    -- alert_mutes' unique index (alert_mutes_target_uidx) is made below, once
    -- endpoint_checks exists: a mute may name an endpoint check too.
    create table if not exists alert_preferences (
      user_id uuid not null references users(id) on delete cascade,
      organization_id uuid not null references organizations(id) on delete cascade,
      push boolean not null default true,
      email boolean not null default false,
      min_severity text not null default 'warning' check (min_severity in ('warning','critical')),
      updated_at timestamptz not null default now(),
      primary key (user_id,organization_id)
    );

    -- P4: machine restarts and shutdowns from WECOMMANDER and whether they came back (machine-power.ts).
    create table if not exists power_operations (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations(id) on delete cascade,
      device_id uuid references devices(id) on delete cascade,
      ssh_target_id text,
      ssh_user_id uuid references users(id) on delete set null,
      action text not null check (action in ('restart','shutdown')),
      requested_by text not null,
      requested_at timestamptz not null default now(),
      delay_seconds integer not null default 5,
      scheduled_at timestamptz not null,
      previous_boot_id text,
      previous_boot_time timestamptz,
      state text not null default 'scheduled' check (state in ('scheduled','went_down','back','failed','timed_out')),
      went_down_at timestamptz,
      back_at timestamptz,
      boot_id text,
      boot_time timestamptz,
      error text,
      updated_at timestamptz not null default now(),
      check ((device_id is null) <> (ssh_target_id is null))
    );
    create index if not exists power_operations_device_idx
      on power_operations(organization_id,device_id,requested_at desc) where device_id is not null;
    create index if not exists power_operations_ssh_idx
      on power_operations(organization_id,ssh_target_id,requested_at desc) where ssh_target_id is not null;
    create index if not exists power_operations_active_idx
      on power_operations(requested_at) where state in ('scheduled','went_down','timed_out');

    -- P5b (INF-16, INF-20): endpoint checks (HTTP, TCP, TLS) on a schedule, from
    -- the gateway (public targets only) or from one agent device (endpoint-checks.ts).
    -- Results are kept 7 days; their alerts are alert_events with endpoint_check_id
    -- (subject = the check id). No foreign key from alert_events: a deleted check's
    -- resolved events stay in the history.
    create table if not exists endpoint_checks (
      id uuid primary key default gen_random_uuid(),
      organization_id uuid not null references organizations(id) on delete cascade,
      name text not null,
      kind text not null check (kind in ('http','tcp','tls')),
      target text not null,
      via_device_id uuid,
      interval_seconds integer not null default 300 check (interval_seconds in (60,300,900,3600)),
      timeout_ms integer not null default 10000 check (timeout_ms between 1000 and 30000),
      enabled boolean not null default true,
      http jsonb,
      tls_warn_days integer not null default 14 check (tls_warn_days between 1 and 90),
      created_by text not null default '',
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create index if not exists endpoint_checks_org_idx on endpoint_checks(organization_id,created_at);
    create table if not exists endpoint_results (
      id bigserial primary key,
      check_id uuid not null references endpoint_checks(id) on delete cascade,
      organization_id uuid not null references organizations(id) on delete cascade,
      at timestamptz not null default now(),
      ok boolean not null,
      latency_ms integer,
      status integer,
      error text,
      tls_expires_at timestamptz,
      tls_issuer text,
      tls_subject text
    );
    create index if not exists endpoint_results_check_idx on endpoint_results(check_id,at desc);
    create index if not exists endpoint_results_at_idx on endpoint_results(at);
    alter table alert_events add column if not exists endpoint_check_id uuid;
    -- "Yapay zekâma bırak" in the apps: the person handed this alert to their AI (alerts_list ai_requested, MCP prompt fix_alerts).
    alter table alert_events add column if not exists ai_requested_at timestamptz;
    alter table alert_events add column if not exists ai_requested_by text;
    alter table alert_events drop constraint if exists alert_events_check;
    alter table alert_events drop constraint if exists alert_events_target_check;
    alter table alert_events add constraint alert_events_target_check
      check (num_nonnulls(device_id, ssh_target_id, endpoint_check_id) = 1);
    create index if not exists alert_events_endpoint_idx
      on alert_events(endpoint_check_id) where endpoint_check_id is not null;
    -- A mute names a device, an SSH server, an endpoint check or (none) the workspace.
    alter table alert_mutes add column if not exists endpoint_check_id uuid references endpoint_checks(id) on delete cascade;
    alter table alert_mutes drop constraint if exists alert_mutes_check;
    alter table alert_mutes drop constraint if exists alert_mutes_target_check;
    alter table alert_mutes add constraint alert_mutes_target_check
      check (num_nonnulls(device_id, ssh_target_id, endpoint_check_id) <= 1);
    drop index if exists alert_mutes_scope_uidx;
    create unique index if not exists alert_mutes_target_uidx
      on alert_mutes(organization_id,(coalesce(device_id::text,'')),(coalesce(ssh_target_id,'')),(coalesce(endpoint_check_id::text,'')));

    -- B03 (docs/OPERATION_STATE_MACHINE.md): every approval-gated high-risk
    -- operation and its delivery state (operations.ts). The id is a UUIDv7 made
    -- by the gateway; the agent journals it before running. action_summary is
    -- masked (no command bodies); refund_action holds the approved action only
    -- until the operation is final (NOT_EXECUTED_PROVEN gives the approval back).
    create table if not exists operations (
      id uuid primary key,
      organization_id uuid not null references organizations(id) on delete cascade,
      device_id uuid references devices(id) on delete cascade,
      ssh_target_id text,
      approval_request_id uuid,
      approval_nonce text,
      action_kind text not null,
      action_summary text not null default '',
      idempotency_key text,
      request_hash text,
      state text not null check (state in ('APPROVED','DISPATCHED','ACCEPTED','RUNNING','SUCCEEDED','FAILED',
        'INTERRUPTED','UNKNOWN','NOT_EXECUTED_PROVEN','DENIED')),
      result jsonb check (result is null or octet_length(result::text) <= 70000),
      error text,
      refund_action jsonb,
      requested_by text not null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      finished_at timestamptz
    );
    create unique index if not exists operations_idempotency_idx
      on operations(organization_id,idempotency_key) where idempotency_key is not null;
    create index if not exists operations_org_created_idx on operations(organization_id,created_at desc);
    create index if not exists operations_open_idx
      on operations(device_id,state) where state in ('APPROVED','DISPATCHED','ACCEPTED','RUNNING','UNKNOWN');

    -- P6b: the agent's operation journal health from its hello ('ok' or
    -- 'corrupt'; null for older agents). A corrupt journal refuses every
    -- high-risk action until a person resets it from an app.
    alter table devices add column if not exists operation_journal text;
    do $$ begin
      if not exists (select 1 from pg_constraint where conname='devices_operation_journal_check') then
        alter table devices add constraint devices_operation_journal_check
          check (operation_journal is null or operation_journal in ('ok','corrupt'));
      end if;
    end $$;

    -- P6b (INF-23, docs/REMEDIATION.md): an AI's remediation proposal. Steps are
    -- typed, allowlisted tool calls; nothing runs until a person approves the
    -- exact steps (stepsHash) in an app, whatever the device's trust.
    create table if not exists remediation_proposals (
      id uuid primary key,
      organization_id uuid not null references organizations(id) on delete cascade,
      device_id uuid references devices(id) on delete cascade,
      ssh_target_id text,
      alert_id uuid,
      created_by text not null,
      title text not null check (char_length(title) between 1 and 200),
      diagnosis text not null check (char_length(diagnosis) <= 4000),
      risk text not null check (risk in ('low','medium','high')),
      steps jsonb not null,
      verify jsonb not null default '[]'::jsonb,
      wait_seconds integer not null default 30 check (wait_seconds between 0 and 600),
      steps_hash text not null,
      state text not null check (state in ('PROPOSED','APPROVED','REJECTED','EXPIRED','RUNNING','VERIFYING',
        'SUCCEEDED','FAILED','PARTIAL','VERIFY_FAILED','CANCELLED')),
      decided_by text,
      decided_at timestamptz,
      decision_reason text,
      expires_at timestamptz not null default now() + interval '24 hours',
      started_at timestamptz,
      finished_at timestamptz,
      step_results jsonb not null default '[]'::jsonb,
      verify_results jsonb not null default '[]'::jsonb,
      error text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      check (num_nonnulls(device_id, ssh_target_id) = 1)
    );
    create index if not exists remediation_proposals_org_created_idx
      on remediation_proposals(organization_id,created_at desc);
    create index if not exists remediation_proposals_open_idx
      on remediation_proposals(state,updated_at) where state in ('PROPOSED','APPROVED','RUNNING','VERIFYING');

    -- One machine, one record (docs/DEVICE_IDENTITY.md): the salted SHA-256 of
    -- the OS machine id the agent sends on enroll and in its hello (null for
    -- older agents or when unreadable). A re-enrollment of the same machine
    -- into the same organization reuses the record instead of adding one.
    alter table devices add column if not exists machine_key text;
    create index if not exists devices_org_machine_key_idx
      on devices(organization_id,machine_key)
      where machine_key is not null and revoked_at is null;

    -- Pre-sign-in presence (device-presence.ts, docs/DEVICE_PRESENCE.md): the
    -- Windows helper service reports "on, no one signed in" with a separate
    -- key (only its SHA-256 is stored) that can do nothing else.
    alter table devices add column if not exists presence_key_hash text;
    alter table devices add column if not exists presence_at timestamptz;
    alter table devices add column if not exists presence_booted_at timestamptz;
    alter table devices add column if not exists presence_metrics jsonb;

    -- An AI's proposal to remove an offline device record (device-removal.ts).
    -- Nothing is removed until an admin approves it in an app; one open
    -- proposal per device.
    create table if not exists device_removal_proposals (
      id uuid primary key,
      organization_id uuid not null references organizations(id) on delete cascade,
      device_id uuid not null references devices(id) on delete cascade,
      created_by text not null,
      reason text not null check (char_length(reason) between 1 and 1000),
      state text not null check (state in ('PROPOSED','REMOVED','REJECTED','EXPIRED')),
      decided_by text,
      decided_at timestamptz,
      decision_reason text,
      expires_at timestamptz not null default now() + interval '7 days',
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create unique index if not exists device_removal_proposals_open_idx
      on device_removal_proposals(device_id) where state='PROPOSED';
    create index if not exists device_removal_proposals_org_created_idx
      on device_removal_proposals(organization_id,created_at desc);

    insert into organizations(name)
      select 'Self Hosted'
      where not exists(select 1 from organizations);
    `;

    const constraints = [
      ["devices_assigned_relay_fk", "assigned_relay_id"],
      ["devices_connected_relay_fk", "connected_relay_id"],
    ] as const;

    // The SQL and FK definitions determine the migration revision. Unchanged
    // restarts must not repeatedly acquire DDL locks on live business tables:
    // concurrent audit writes and startup DDL can otherwise deadlock.
    const fingerprint = crypto.createHash("sha256")
      .update(migrationSql)
      .update(JSON.stringify(constraints))
      .digest("hex");
    await client.query(`
      create table if not exists commender_schema_migrations (
        fingerprint text primary key,
        applied_at timestamptz not null default now()
      )
    `);
    const alreadyApplied = await client.query(
      "select 1 from commender_schema_migrations where fingerprint=$1",
      [fingerprint],
    );
    if (alreadyApplied.rowCount) {
      await client.query("commit");
      return;
    }

    await client.query(migrationSql);
    for (const [constraintName, columnName] of constraints) {
      const exists = await client.query(
        `select 1
           from pg_constraint
          where conname=$1
            and conrelid='devices'::regclass`,
        [constraintName],
      );
      if (!exists.rowCount) {
        await client.query(
          `alter table devices
             add constraint ${constraintName}
             foreign key (${columnName})
             references relay_nodes(id)
             on delete set null`,
        );
      }
    }

    await client.query(
      "insert into commender_schema_migrations(fingerprint) values($1)",
      [fingerprint],
    );
    await client.query("commit");
  } catch (error) {
    try {
      await client.query("rollback");
    } catch {}
    throw error;
  } finally {
    client.release();
  }
}

export async function defaultOrganizationId(): Promise<string> {
  const result = await db.query<{ id: string }>("select id from organizations order by created_at asc limit 1");
  const row = result.rows[0];
  if (!row) throw new Error("default organization missing");
  return row.id;
}

export async function ready() {
  const result = await db.query("select 1 as ok");
  return result.rowCount === 1;
}

export function auditRetentionDays() {
  const value = Number(process.env.AUDIT_RETENTION_DAYS ?? 90);
  if (!Number.isFinite(value) || value < 0) return 90;
  return Math.min(3650, Math.floor(value));
}

export async function housekeeping() {
  await db.query("delete from oauth_codes where expires_at < now()");
  await db.query("delete from oauth_sessions where refresh_expires_at < now() - interval '1 day' or revoked_at < now() - interval '1 day'");
  await db.query("delete from oauth_clients c where c.created_at < now() - interval '90 days' and not exists(select 1 from oauth_sessions s where s.client_id=c.client_id)");
  await db.query("delete from search_sessions where expires_at < now()");
  await db.query("delete from search_gateway_instances where last_heartbeat_at < now() - interval '10 minutes'");
  await db.query("delete from pairing_codes where expires_at < now() or used_at < now() - interval '1 day'");
  await db.query("delete from approvals where expires_at < now() - interval '1 day'");
  await db.query(
    "delete from browser_sessions where expires_at < now() - interval '1 day' or revoked_at < now() - interval '1 day'",
  );
  await db.query(
    "delete from invitations where (expires_at < now() - interval '7 days') or (accepted_at < now() - interval '30 days') or (revoked_at < now() - interval '30 days')",
  );
  await db.query(
    "delete from pending_signups where expires_at < now() - interval '7 days' or consumed_at < now() - interval '7 days'",
  );
  await db.query(
    "delete from auth_tokens where expires_at < now() - interval '7 days' or consumed_at < now() - interval '7 days'",
  );
  await db.query(
    "update mail_outbox set locked_at=null,locked_by=null where sent_at is null and failed_at is null and locked_at < now() - interval '10 minutes'",
  );
  await db.query(
    "delete from mail_outbox where sent_at < now() - interval '30 days' or failed_at < now() - interval '30 days'",
  );
  await db.query(
    `update approval_requests
        set status='expired',
            action=jsonb_build_object('kind',action_kind,'redacted',true)
      where status in ('pending','approved')
        and expires_at<=now()`,
  );
  await db.query(
    "delete from approval_requests where created_at < now() - interval '30 days'",
  );
  await db.query(
    "delete from scheduled_task_runs where created_at < now() - interval '90 days' and status not in ('queued','running')",
  );
  // Alerts (P3): raw samples 7 days, resolved events 90 days, ended mutes a day.
  await db.query("delete from device_metric_samples where at < now() - interval '7 days'");
  // Metric history (P5e): hourly rollups 90 days, daily rollups 400 days.
  await db.query("delete from device_metric_rollups where resolution='1h' and bucket < now() - interval '90 days'");
  await db.query("delete from device_metric_rollups where resolution='1d' and bucket < now() - interval '400 days'");
  await db.query("delete from alert_events where state='resolved' and resolved_at < now() - interval '90 days'");
  await db.query("delete from alert_mutes where until < now() - interval '1 day'");
  await db.query("delete from power_operations where requested_at < now() - interval '90 days'");
  // B03 operations: finished ones 90 days; an approved action is not kept past its approval's life.
  await db.query("delete from operations where finished_at < now() - interval '90 days'");
  // P6b remediation proposals: 180 days (open ones are expired or settled long before).
  await db.query("delete from remediation_proposals where created_at < now() - interval '180 days'");
  // AI device-removal proposals: expire after 7 days, kept 180 days.
  await db.query("update device_removal_proposals set state='EXPIRED', updated_at=now() where state='PROPOSED' and expires_at<=now()");
  await db.query("delete from device_removal_proposals where created_at < now() - interval '180 days'");
  await db.query("update operations set refund_action=null where refund_action is not null and created_at < now() - interval '15 minutes'");
  // Endpoint checks (P5b): results 7 days.
  await db.query("delete from endpoint_results where at < now() - interval '7 days'");
  // Events of a revoked device or an SSH server no longer shared cannot clear by themselves.
  await db.query(
    `update alert_events e set state='resolved', resolved_at=now(), updated_at=now()
      where e.state<>'resolved' and (
        (e.device_id is not null and exists(select 1 from devices d where d.id=e.device_id and d.revoked_at is not null))
        or (e.ssh_target_id is not null and not exists(
          select 1 from connector_targets t where t.organization_id=e.organization_id and t.target_id=e.ssh_target_id))
        or (e.endpoint_check_id is not null and not exists(
          select 1 from endpoint_checks c where c.id=e.endpoint_check_id)))`,
  );
  // Remote SSH calls are answered within minutes; nothing of them is kept.
  await db.query("delete from connector_calls where deadline < now() - interval '10 minutes'");

  // Growth counters: aggregates are kept about two years, app check-ins 400 days.
  await db.query("delete from analytics_daily where day < current_date - 800");
  await db.query("delete from center_daily where day < current_date - 400");

  const retentionDays = auditRetentionDays();
  if (retentionDays > 0) {
    await db.query(
      "delete from audit_logs where created_at < now() - ($1::int * interval '1 day')",
      [retentionDays],
    );
  }
}
