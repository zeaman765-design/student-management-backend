// Manually invoked setup for approved security indexes on the application DB.
// Usage:
// node .\\scripts\\ensureApplicationSecurityIndexes.js --database express --confirm-database express --cluster-host <host> --confirm-cluster-host <host>
//
// The application URI is read from MONGODB_URI after the existing database
// configuration loads dotenv. The URI and credentials are never logged.

"use strict";

const {
    parseConfirmedTarget
} = require("./ensureFileIndexes");
const {
    APPROVED_APPLICATION_DATABASES,
    assertApprovedApplicationDatabase,
    validateApplicationDatabaseTarget: validateSharedApplicationTarget
} = require("../config/applicationDatabaseTarget");
const securityIndexSetup = require("../services/securityIndexSetup");

const { SecurityIndexSetupError } = securityIndexSetup;

const fail = (message) => { throw new SecurityIndexSetupError(message); };

const getConfirmedTarget = (args) => {
    let target;
    try {
        target = parseConfirmedTarget(args);
    } catch (_) {
        fail("Matching database and cluster-host confirmation arguments are required.");
    }
    try {
        assertApprovedApplicationDatabase(target.databaseName);
    } catch (err) {
        fail(err.message);
    }
    return target;
};

const validateApplicationTarget = (args, configuredUri) => {
    try {
        return validateSharedApplicationTarget(args, configuredUri);
    } catch (err) {
        fail(err.message);
    }
};

const runSetup = async (args = process.argv.slice(2)) => {
    // Parse explicit confirmations before loading environment configuration.
    const target = getConfirmedTarget(args);

    // config/db.js loads the project's normal dotenv configuration but does
    // not connect unless its exported connection function is called.
    require("../config/db");
    const configuredUri = process.env.MONGODB_URI;
    const validatedTarget = validateApplicationTarget(args, configuredUri);
    if (validatedTarget.databaseName !== target.databaseName ||
        validatedTarget.clusterHost !== target.clusterHost) {
        fail("The configured application target does not match the confirmations.");
    }

    let verified = false;
    try {
        await securityIndexSetup.runApplicationSecurityIndexSetup(args, validatedTarget.uri);
        verified = true;
    } catch (error) {
        console.error(error instanceof SecurityIndexSetupError
            ? error.message
            : "Application security index setup failed safely; diagnostic details were withheld.");
        process.exitCode = 1;
    }

    if (verified) {
        console.log("Verified all 17 approved security indexes in the confirmed application database.");
    }
};

if (require.main === module) {
    runSetup().catch(() => {
        console.error("Application security index setup failed safely.");
        process.exitCode = 1;
    });
}

module.exports = {
    getConfirmedTarget,
    validateApplicationTarget,
    runSetup
};
