# Academic reference index setup

Startup checks for `AcademicYear`, `OrganizationalUnit`, `Department`, and
`Program` are read-only. They verify the existing schema indexes and retain the
data checks for trimmed academic-year names, current-year state, and
trimmed/uppercased organizational codes. Missing or incompatible indexes, or
unsafe data, prevent the backend from listening.

Index creation is a separate, manually invoked operation. Before any database
execution, review `scripts/ensureAcademicReferenceIndexes.js`,
`services/academicReferenceIndexReadiness.js`, and the declared model indexes.
The command requires an explicit database and cluster-host confirmation:

```powershell
node .\scripts\ensureAcademicReferenceIndexes.js --database express --confirm-database express --cluster-host "<approved-host>" --confirm-cluster-host "<approved-host>"
```

The script validates the configured application target before connecting,
disables Mongoose automatic index and collection creation, requires the four
collections to exist, and checks collection collation, all existing index
candidates, and all data preflights before creating any missing approved
index. It never drops an index or changes documents. It verifies the resulting
index definitions afterward.

Index builds are separate database operations and are not transactional. If a
later build fails, earlier indexes may remain. Stop and inspect the sanitized
failure and the database's index metadata, then rerun only after confirming the
partial state; compatible existing indexes are retained and only missing
indexes are created. Do not drop or repair conflicting indexes automatically.

Before execution, an authorized operator should review the confirmed database
and cluster, arrange a recoverable backup as appropriate, pause application
writes that can create or rename these records, and prevent collection drops
or competing index changes until setup and verification finish. The collection
existence recheck narrows the check-to-use window but cannot eliminate a
concurrent-drop race. No setup command has been run as part of this code change.
