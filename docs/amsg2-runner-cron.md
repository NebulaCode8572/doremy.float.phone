# AMSG2 runner cron setup

This configures the independent AMSG2 runner. It does not reuse or modify the
legacy `push_jobs` / `push_outbox` scheduler.

## Preconditions

1. Deploy the Float app version containing `POST /api/amsg2/runner`.
2. Set `AMSG2_RUNNER_SECRET` in the app host's server-side environment. Use a
   randomly generated secret of at least 24 characters. Do not use a
   `NEXT_PUBLIC_` variable.
3. Apply and verify `docs/amsg2-float-schema.sql` against the intended Supabase
   project before scheduling the runner.
4. Confirm the Supabase project has `pg_cron`, `pg_net`, and `supabase_vault`
   installed. The current Float project had all three installed when this guide
   was written.

## Store the endpoint and runner secret in Vault

Run these statements in the Supabase SQL editor, replacing the placeholders.
The secret value below must exactly match the app host's `AMSG2_RUNNER_SECRET`.

```sql
select vault.create_secret(
  'https://YOUR-FLOAT-DEPLOYMENT-HOST',
  'amsg2_runner_base_url',
  'Base URL for the Float AMSG2 runner'
);

select vault.create_secret(
  'REPLACE_WITH_THE_SAME_AMSG2_RUNNER_SECRET_SET_ON_THE_APP_HOST',
  'amsg2_runner_secret',
  'Shared secret for the Float AMSG2 runner cron'
);
```

Do not put either value in client-side code, a `NEXT_PUBLIC_` variable, or a
committed SQL migration. Vault stores the values encrypted; the scheduled
command reads them only when it runs.

## Schedule one runner tick per minute

Use `cron.schedule` (do not insert/update `cron.job` directly):

```sql
select cron.schedule(
  'amsg2-runner-every-minute',
  '* * * * *',
  $amsg2$
    select net.http_post(
      url := (
        select decrypted_secret
        from vault.decrypted_secrets
        where name = 'amsg2_runner_base_url'
      ) || '/api/amsg2/runner',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-amsg2-runner-secret', (
          select decrypted_secret
          from vault.decrypted_secrets
          where name = 'amsg2_runner_secret'
        )
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 55000
    );
  $amsg2$
);
```

The runner claims at most one due task per invocation. Transient provider/network failures return to `pending` with exponential retry backoff: 1 minute after the first failed attempt and 2 minutes after the second, before terminal failure at the configured attempt limit. Task claiming is atomic,
so overlapping ticks cannot claim the same task. The HTTP timeout is set below
the app route's 60-second execution limit and above the provider request's
45-second timeout.

## Provider endpoint security

At send time, the server-side runner independently validates the decrypted
provider URL. It requires HTTPS, rejects URL credentials/fragments and
unapproved query parameters, resolves all DNS A/AAAA records, and refuses the
endpoint if any answer is not globally routable. The validated addresses are
pinned into the outbound connection so a later DNS change cannot redirect the
request to a private or link-local address. Redirects are rejected, DNS lookup
has a 5-second timeout, and provider responses are capped at 4 MiB.

The one supported query parameter is `key`, used by Float's native Gemini
request format. Provider API keys are redacted from task failure messages.
Custom model gateways must therefore use a public HTTPS hostname and cannot
depend on redirects or private-network DNS targets.

## Verify

Inspect the schedule:

```sql
select jobid, jobname, schedule, active
from cron.job
where jobname = 'amsg2-runner-every-minute';
```

Inspect recent executions:

```sql
select jobid, status, start_time, end_time, return_message
from cron.job_run_details
where jobid = (
  select jobid from cron.job
  where jobname = 'amsg2-runner-every-minute'
)
order by start_time desc
limit 20;
```

A successful HTTP request should return JSON containing `ok: true` and task
counters. An invocation with no due task should still return successfully with
`claimed: 0`. Also inspect the Float app's server logs for
`/api/amsg2/runner` requests and verify a test task reaches the AMSG2 outbox
and is imported by a device.

## Remove the schedule

```sql
select cron.unschedule('amsg2-runner-every-minute');
```

Removing the cron job does not delete AMSG2 tasks or outbox rows. It only stops
future runner invocations.

## Important

Creating this schedule does not itself enable AMSG2 for a user. Keep the
server-side engine set to `legacy` until the schema is applied, the runner is
deployed, the secret is configured, and end-to-end delivery is verified.
