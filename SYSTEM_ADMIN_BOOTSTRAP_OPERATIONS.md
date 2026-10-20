# One-time system administrator bootstrap

The bootstrap is a manually invoked operation. It has no HTTP route. The CLI
requires the configured actor ID to match the actor confirmation flags, then
checks that actor is enabled in the database and is distinct from the target.
The command-line actor ID is a confirmation only; it does not authorize the
grant by itself.

## Protected operator environment

The application can validate the values it receives, but Node.js cannot prove
which person or process supplied `process.env`. Run the CLI only from a
dedicated, trusted operator account or an equivalently restricted deployment
job. That account must be the only account allowed to launch the bootstrap and
to set or alter `ASTU_SYSTEM_ADMIN_BOOTSTRAP_ENABLED`,
`ASTU_SYSTEM_ADMIN_BOOTSTRAP_ACTOR_ID`, and `MONGODB_URI` for that process.
Restrict write and execute access to the backend source and this script as well.
Do not expose the bootstrap environment to untrusted users, web requests,
general-purpose CI jobs, or shared shells. Do not treat an environment variable
or a CLI confirmation as proof of human identity.

Prefer setting the enable flag and actor ID only in the restricted, one-time
operator process environment instead of keeping the enable flag in a long-lived
backend service environment. Clear that temporary enablement after the
operation. The script itself does not print configuration values.

If the deployment cannot enforce these account, process-environment, and file
access restrictions, do not run this bootstrap. The application does not
independently attest operating-system identity or the provenance of environment
variables.

## Target and transport checks

The operator must confirm database `express` and the intended cluster host in
both command-line confirmation pairs. Before opening a connection, the service
validates the configured URI's database path and host against those values,
rejects database overrides and fragments, and requires TLS. For a
`mongodb+srv` URI it relies on the driver's secure TLS default unless the URI
explicitly disables TLS; for a standard `mongodb` URI it requires TLS to be
explicitly enabled. Unsafe certificate or hostname validation overrides are
rejected, custom CA-file and TLS server-name overrides are rejected, and the
connection options require `tls: true`.

After connecting, the service checks both Mongoose's database name and the
driver database name. This verifies the selected database name. It does not
provide independent remote-cluster attestation beyond the pre-connection URI
host comparison and normal TLS certificate/hostname validation by the driver.

## Mutation and uncertain outcomes

The service owns the dedicated connection, disables automatic index and
collection creation, checks required collections and security readiness, and
binds all participating models to that connection. The assignment, durable
one-time role marker, and approved audit event are written through one
`runAuditedTransaction` call. The mutation callback is not retried by the
application. A reported uncertain commit must be checked with `--verify-only`;
`no_evidence_visible` is not proof of rollback. Do not retry an uncertain
operation until the state is resolved by an authorized operator. The bootstrap
marker is never cleared after revocation; a later grant needs a separate
approved and audited procedure.
