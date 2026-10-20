const assert = require("node:assert/strict");
const { test } = require("node:test");
const { buildSecurityMigrationReport } = require("../scripts/securityMigrationReport");

test("migration report summarizes without exposing identifiers or granting privileges", () => {
    const report = buildSecurityMigrationReport({
        users: [
            { _id: "private-user-1", email: "private@example.test", role: "admin" },
            { _id: "private-user-2", email: "another@example.test", role: "user" },
            { _id: "private-user-3", role: "unknown" }
        ],
        students: [
            { _id: "private-student-1", name: "Private Name" },
            { _id: "private-student-2", linkedUser: "explicit-link" }
        ]
    });

    assert.equal(report.users, 3);
    assert.deepEqual(report.legacyRoleCounts, { user: 1, admin: 1, other: 1 });
    assert.equal(report.administratorsRequiringManualReview, 1);
    assert.equal(report.studentsWithoutExplicitUserLink, 1);
    assert.equal(report.automaticLinking, false);
    assert.equal(report.automaticPrivilegeGranting, false);
    assert.equal(report.personalIdentifiersIncluded, false);
    const serialized = JSON.stringify(report);
    for (const secret of ["private-user", "private-student", "private@example", "Private Name"]) {
        assert.equal(serialized.includes(secret), false);
    }
});

test("migration report rejects incomplete input and does not mutate its snapshot", () => {
    const snapshot = { users: [{ role: "admin" }], students: [] };
    const before = JSON.stringify(snapshot);
    assert.throws(() => buildSecurityMigrationReport({ users: [] }), /users and students arrays/);
    buildSecurityMigrationReport(snapshot);
    assert.equal(JSON.stringify(snapshot), before);
});
