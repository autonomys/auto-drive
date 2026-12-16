# Security policy

## Reporting a vulnerability

Report security issues privately through this repository's [Security tab](https://github.com/autonomys/auto-drive/security): choose **Report a vulnerability**, or go straight to the [reporting form](https://github.com/autonomys/auto-drive/security/advisories/new). Only the Auto Drive maintainers can see your report.

Do not open a public issue, pull request, discussion or forum post about a vulnerability, and do not share the details anywhere else until a fix is out.

A good report explains what is affected and what an attacker could do with it, points to the code or endpoint involved, and gives step-by-step instructions to reproduce it.

## Scope

In scope:

- The code in this repository: the web app, the backend (REST, S3-compatible and download APIs), the auth service, the Hasura configuration and the smart contracts.
- The hosted Auto Drive service that the Autonomys team runs from this code: `ai3.storage` and its subdomains, and the APIs under `auto-drive.autonomys.xyz`.

Reported elsewhere:

- The Auto SDK (`@autonomys/*` packages on npm): use the [Auto SDK form](https://github.com/autonomys/auto-sdk/security/advisories/new).
- The Autonomys protocol, node and farmer: use the [Subspace form](https://github.com/autonomys/subspace/security/advisories/new).
- Third-party dependencies: report to the upstream project. If you can show the issue is exploitable in Auto Drive, report that here as well.

If you are not sure which repository an issue belongs to, report it where it seems closest and we will coordinate.

Not treated as vulnerabilities:

- Denial of service by sheer volume of traffic.
- Automated scanner output without a demonstrated impact.
- Missing best-practice headers or settings without a working attack.
- Social engineering or phishing of our team or users.

## Rules for testing

- Where you can, test against a local copy instead of the hosted service. For the S3-compatible API, use the [`auto-drive-test` container](docker/auto-drive-test/README.md): it runs the same S3 code path as production on local storage, starts empty and publishes nothing to the Autonomys Network. For the rest of Auto Drive, run it from source as the [README](README.md) describes.
- Use only accounts and files you own. Do not access, change or delete anyone else's data. If you reach someone else's data by accident, stop, do not keep or share it, and say so in your report.
- Files uploaded to Auto Drive are stored permanently on the Autonomys Network and cannot be removed from it. Use small, harmless test files, and never upload real secrets, personal data or malware.
- Do not run denial-of-service attacks, load tests or high-volume automated scans against the hosted service.

## What to expect

- We acknowledge your report within 3 business days.
- We send you our initial assessment, including whether we accept the report and how severe we think it is, within 10 business days.
- We aim to fix critical and high severity issues within 30 days and others within 90 days, and we keep you updated until the fix is deployed.
- Once the fix is deployed, we publish a security advisory and credit you, unless you prefer not to be named. Please keep the details private until then.

We fix issues on the `main` branch and in the hosted service. Older versions are not maintained.

## Contribution Contest rewards

Valid reports may be eligible for a reward under the Subspace Foundation [Contribution Contest](https://forum.autonomys.xyz/t/subspace-foundation-contribution-contest/4993). To be considered, a report must be original, include evidence, and be submitted privately through the form above. A vulnerability disclosed publicly before its fix is out may not be eligible. Rewards are decided by the Subspace Foundation under the contest's [terms and conditions](https://subspace.foundation/community-initiative).
