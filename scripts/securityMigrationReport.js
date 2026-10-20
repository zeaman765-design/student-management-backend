// Pure, read-only report builder. It accepts an already obtained snapshot and
// has no startup, filesystem, MongoDB, or write dependencies.

const buildSecurityMigrationReport = (snapshot) => {
    if (!snapshot || !Array.isArray(snapshot.users) || !Array.isArray(snapshot.students)) {
        throw new TypeError("Snapshot must contain users and students arrays");
    }

    const legacyRoleCounts = { user: 0, admin: 0, other: 0 };
    for (const user of snapshot.users) {
        if (user?.role === "user") legacyRoleCounts.user += 1;
        else if (user?.role === "admin") legacyRoleCounts.admin += 1;
        else legacyRoleCounts.other += 1;
    }

    return Object.freeze({
        mode: "read-only-summary",
        users: snapshot.users.length,
        legacyRoleCounts,
        administratorsRequiringManualReview: legacyRoleCounts.admin,
        students: snapshot.students.length,
        studentsWithoutExplicitUserLink: snapshot.students.filter((student) => !student?.linkedUser).length,
        automaticLinking: false,
        automaticPrivilegeGranting: false,
        personalIdentifiersIncluded: false
    });
};

module.exports = { buildSecurityMigrationReport };
