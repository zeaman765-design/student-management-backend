"use strict";

// Manually invoked, one-time bootstrap only. The actor flags confirm the
// protected deployment actor setting; they are not authorization by themselves.
// Grant:
// node .\\scripts\\bootstrapSystemAdmin.js --database express --confirm-database express --cluster-host <approved-host> --confirm-cluster-host <approved-host> --user-id <target-id> --confirm-user-id <target-id> --actor-user-id <approved-actor-id> --confirm-actor-user-id <approved-actor-id> --execute yes
// Read-only verification after an uncertain result:
// node .\\scripts\\bootstrapSystemAdmin.js --database express --confirm-database express --cluster-host <approved-host> --confirm-cluster-host <approved-host> --user-id <target-id> --confirm-user-id <target-id> --actor-user-id <approved-actor-id> --confirm-actor-user-id <approved-actor-id> --verify-only yes
// Run only from the protected operator environment documented in
// SYSTEM_ADMIN_BOOTSTRAP_OPERATIONS.md. The service owns validation and
// its dedicated connection; this wrapper never accepts connection/model overrides.

const runSystemAdminBootstrap = async (args = process.argv.slice(2)) => {
    // This loads the established dotenv configuration without opening a
    // connection. The service validates the captured URI before connecting.
    require("../config/db");
    const { runSystemAdminBootstrap: run } = require("../services/systemAdminBootstrapService");
    const result = await run(args);

    if (result.mode === "execute" && result.complete) {
        console.log("System administrator bootstrap committed and students:read:any was verified.");
        return;
    }
    console.log(JSON.stringify({
        bootstrapState: result.bootstrapState,
        assignmentStatus: result.assignmentStatus,
        authorizationReadiness: result.authorizationReadiness,
        studentsReadAny: result.studentsReadAny,
        complete: result.complete
    }));
    if (!result.complete) process.exitCode = 1;
};

if (require.main === module) {
    runSystemAdminBootstrap().catch((error) => {
        process.exitCode = 1;
        if (error && error.name === "SystemAdminBootstrapError" && typeof error.message === "string") {
            console.error(error.message);
        } else {
            console.error("Bootstrap failed safely; internal diagnostics were withheld.");
        }
    });
}
