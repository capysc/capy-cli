## Mandatory connector architecture gate

STOP ALL MERGES until the following requirements are implemented and independently verified.

Separation of concerns is a mandatory architectural invariant. This corrective pass covers connector work introduced by Codex during the week starting 2026-12-17 06:37 UTC, including other sessions, the whole Keep PR #246 and subsequent corrections. Scan the entire resulting state. Report inherited behavior separately. Preserve unrelated product features and do not migrate the legacy CLI connect, rotate or import adapters. A new dependency on inherited provider behavior still fails the gate.

1. **Connectors are the sole source of provider-specific knowledge and behavior.** This includes discovery, catalog entries, authentication protocols, endpoints, scopes, commands, response parsing, validation, normalization, resource relationships, issuance rules, and provider-specific instructions.
2. **Keep, CLI, and service must remain provider-agnostic.** They may implement generic capabilities and independent security enforcement. Adding a connector using existing capabilities must require zero changes or releases to these repositories.
3. **Renaming does not constitute separation.** Moving provider-specific logic into generic-looking functions, JSON registries, generated files, fixtures, or configuration within these repositories is a violation.
4. **Audit the entire resulting repository state, not just the PR diff.** Include existing implementation, dependencies, generated artifacts, tests, fixtures, and deployment paths. Exclude genuinely unrelated product functionality, such as Capy's own transactional email delivery.
5. **Run permanent offline architecture tests before each merge.** Make violations fail the pre-merge command. Do not use GitHub Actions or change branch protection for this gate. Include dependency-boundary checks, provider-specific signature detection, and regression tests against previously rejected implementations.
6. **Prove package-only extensibility.** Introduce a genuinely different synthetic connector with different endpoints, commands, fields, resource relationships, and authentication parameters. Demonstrate discovery, catalog visibility, authentication, retrieval, and storage using unchanged client and service binaries. Renamed copies of existing providers are insufficient.
7. **Require two independent reviewers per PR.** One assesses architectural separation exclusively. The other assesses functional correctness, security, and specification compliance. Neither may review their own implementation.
8. **Require written evidence on every PR**, identifying applicable Linear decisions and acceptance criteria, exact reviewed commit SHA, findings, tests, remaining exceptions, and explicit pass/fail decisions.
9. **Invalidate approval whenever the reviewed commit changes.** Repeat verification against the new commit.
10. **Fail closed.** Any unresolved architectural violation, missing evidence, unverified assumption, or reviewer disagreement blocks merging. Functional test success cannot override architectural failure.
11. **Persist these requirements in the applicable AGENTS.md files and offline tests** so subsequent agents, sessions, context resets, and handoffs inherit them. Run the connector repository's `python3 scripts/architecture/premerge.py` with the four checkouts, proposed commit IDs and evidence directory before every merge. A missing checker, missing evidence, or nonzero exit blocks merging.
12. **Report compliance before merging.** Provide a responsibility matrix showing where every provider-specific decision lives and evidence that removing a connector removes its integration without requiring changes to Keep, CLI, or service.

Do not silently reinterpret, narrow, or relax these requirements. If an existing implementation conflicts with them, report the conflict and resolve it before merging.

Read all three current Linear documents in full before changes, including after resuming, handoff or context reset. Include all three links in each delegation. Identify the applicable decisions and cases and inspect current source before edits. Stop edits if access is unavailable.

- [Architecture and DSL decisions](https://linear.app/capysec/document/connector-flows-architecture-and-dsl-decisions-c2cea39b5c39)
- [Acceptance criteria](https://linear.app/capysec/document/connector-flows-acceptance-criteria-d67a4c6b7b09)
- [Architecture](https://linear.app/capysec/document/architecture-3324003a25a3)
