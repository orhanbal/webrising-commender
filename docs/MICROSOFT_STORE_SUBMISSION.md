# Microsoft Store submission

The Store copy of WECOMMANDER for Windows (`UnmadeThings.WECOMMANDER`, Store ID
`9P66C88PSBP6`) only updates through the Store. `.github/workflows/store-submission.yml` runs
every 3 hours (and by hand): when production runs a version the Store does not
have yet, it sends that release's Store package to Partner Center and commits
it for certification. It is not chained to promote-production because
`workflow_run` is reserved for the distribution workflows
(`scripts/release-workflows.test.mjs`).

## What it sends

- The `WECOMMANDER-Store-x64` artifact of the main `ci` run for the production
  commit (`center-windows-store` job): an unsigned MSIX, version
  `1.0.<ci run number>.0`. Partner Center signs it.
- The package replaces the earlier ones in the new submission. Listings,
  pricing and other submission settings are copied from the last published
  submission by Partner Center and are not changed.
- A version that is not newer than every package already in the Store is
  skipped (a rollback, or a release that was already submitted).
- While a submission is pending in Partner Center (the previous release still
  in certification, or one started there by hand) nothing is sent and the run
  says so; it never deletes it. A later run sends the release once it is done.

Certification usually takes from a few hours to a few days. The workflow ends
when Partner Center has accepted the commit, not when certification ends.

## One-time setup (no cost)

1. Partner Center → Account settings → Tenants: associate a Microsoft Entra
   tenant, or create a new one there. No Azure subscription is needed.
2. Partner Center → Account settings → User management → Microsoft Entra
   applications → Create Microsoft Entra application. Give it the **Manager**
   role, then add a key (client secret).
3. In GitHub → Settings → Environments, open (or create) `microsoft-store` and
   add three environment secrets:
   - `STORE_TENANT_ID`: the tenant ID
   - `STORE_CLIENT_ID`: the application's client ID
   - `STORE_CLIENT_SECRET`: the key
4. Run `store-submission` once from the Actions tab (it submits the current
   production package), or wait for the next scheduled run.

Until the secrets are set the workflow succeeds with a notice and sends
nothing. The key expires (1 or 2 years, as chosen in Partner Center): add a new
one there and replace `STORE_CLIENT_SECRET`.

## By hand

Actions → store-submission → Run workflow, optionally with a main commit SHA
(default: the `production` branch).
