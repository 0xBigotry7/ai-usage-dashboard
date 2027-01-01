# Monitor Cloud Sync costs

Operators of a self-hosted [Cloud Sync service](cloud-sync.md) can run
[scripts/cloud-costs.mjs](../scripts/cloud-costs.mjs) hourly from a trusted
scheduler. The command queries Cloudflare Analytics once over HTTPS. It reads
aggregate counts for the account and the League Worker and database. It has
no collector dependency, issues no SQL and stores no local state.

## Set up the check

Use a dedicated [Cloudflare API token](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/)
restricted to the relevant account with **Account Analytics → Read**.
Inject these values into the process environment from the scheduler. Keep
the token and deployment identifiers out of the checkout and command line.
Run trusted code only, never a pull request with access to this token.

| Environment variable | Value |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Account Analytics token |
| `CLOUDFLARE_ACCOUNT_ID` | 32-character Cloudflare account ID |
| `BURNRINGS_D1_ID` | UUID of the League D1 binding |
| `BURNRINGS_RENEWAL_DAY` | UTC day of the Workers subscription renewal, 1–31. Short months use their last day. |
| `BURNRINGS_WORKER` | Worker script name, defaults to `ai-usage-league` |
| `BURNRINGS_WARN_PERCENT` | Alert at this percent of any account allowance, defaults to 80 |
| `BURNRINGS_SPIKE_FACTOR` | Alert when service activity grows by this multiple, defaults to 3 |

Run the check from a source checkout with Node 22.19 or later.

```sh
node scripts/cloud-costs.mjs
```

Schedule it a few minutes after each hour. Send job failures to the operator
through the scheduler's own notification channel. The check never sends a
message on its own. Keep logs private as they include traffic volumes for
other projects in the same account. Compare the first report with the
Cloudflare dashboard. An idle service and an incorrect Worker name or D1 ID
can both return empty series.

| Exit | Meaning |
| --- | --- |
| 0 | JSON report on stdout, no alerts |
| 1 | JSON report with one or more alerts. Inspect `alerts` and deduplicate by alert name in the scheduler. |
| 2 | Check failed. A short diagnostic goes to stderr. Verify the configuration and Analytics access before relying on subsequent reports. |

## Read a report

- `account` includes **all** Workers and D1 databases in the account through
  the last complete UTC hour. A `threshold` alert means actual usage has
  reached the configured percentage. A `forecast` alert means projected
  usage exceeds the monthly allowance. The projection uses the elapsed
  hours and the length of the current renewal period. It stays null for
  the first 24 hours.
- `service` compares the League Worker and database over the last 24
  complete hours with the daily mean of the preceding seven days. A
  `spike` requires both the configured growth factor and at least 0.1%
  of the account's monthly allowance in 24 hours. The two windows span
  renewal boundaries. Large first syncs can trigger a spike.
- `projectedOverageUSD` estimates the shared account's additional request,
  CPU and D1 row costs under [Workers Paid Standard](https://developers.cloudflare.com/workers/platform/pricing/)
  and [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/).
  It excludes the base fee, storage, other products, discounts and taxes.
  Service traffic already counts toward the account totals.
  [Worker analytics](https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-workers-metrics/)
  and [D1 metrics](https://developers.cloudflare.com/d1/observability/metrics-analytics/)
  may be sampled or delayed. Confirm any charge in Billing.

Investigate a write spike by comparing accepted changes to repeated uploads.
For a read spike, check full-history pulls and leaderboard recomputations.
Check concurrent first syncs and retries when requests jump. The monitor
never throttles clients or changes infrastructure.

Run the synthetic tests without credentials or network access.

```sh
node scripts/run-tests.mjs unit tests/cloud-costs.test.mjs
```
