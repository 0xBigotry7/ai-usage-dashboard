# Security policy

## Supported versions

Security fixes are applied to the current `main` branch. This early project does
not yet maintain multiple release lines.

## Reporting

Report a vulnerability privately through
[GitHub's private vulnerability reporting](https://github.com/0xBigotry7/ai-usage-dashboard/security/advisories/new)
for this repository. Only the maintainers see the report.

If that form is not available to you, open a
[bug report](https://github.com/0xBigotry7/ai-usage-dashboard/issues/new/choose)
that says only that you have a security report to make, with no details, and a
maintainer will arrange a private channel.

Do not include real OAuth tokens, API keys, view codes, ingest tokens, raw CLI
logs, personal usage data, or a live vulnerable deployment in a public issue.

Useful reports include:

- the affected commit;
- the trust boundary that can be crossed;
- a minimal reproduction using synthetic values;
- the expected impact;
- a suggested mitigation, if known.

General provider endpoint breakage without a security impact can be filed as a
normal compatibility issue.
