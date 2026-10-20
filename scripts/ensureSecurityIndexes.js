// Manually invoked test-database setup for the approved security indexes.
// Usage:
// node .\\scripts\\ensureSecurityIndexes.js --database astu_batch1_test --confirm-database astu_batch1_test --cluster-host <host> --confirm-cluster-host <host>
//
// Requires ASTU_TEST_MONGODB_URI and ASTU_TEST_MONGODB_HOST in the process
// environment. This wrapper never uses MONGODB_URI as a connection fallback.

"use strict";

const { validateTestUri } = require("../tests/helpers/testDatabase");
const {
    parseConfirmedTarget,
    normalizeConfirmedHost
} = require("./ensureFileIndexes");
const securityIndexSetup = require("../services/securityIndexSetup");

const DATABASE_NAME = "astu_batch1_test";
const { SecurityIndexSetupError } = securityIndexSetup;

const fail = (message) => { throw new SecurityIndexSetupError(message); };

const getConfirmedTarget = (args) => {
    let target;
    try {
        target = parseConfirmedTarget(args);
    } catch (_) {
        fail("Matching database and cluster-host confirmation arguments are required.");
    }
    if (target.databaseName !== DATABASE_NAME) fail("The confirmed database must be astu_batch1_test.");
    return target;
};

const getValidatedTestUri = (target) => {
    let uri;
    try {
        uri = validateTestUri();
    } catch (_) {
        fail("The dedicated test MongoDB URI could not be validated.");
    }

    let parsed;
    try {
        parsed = new URL(uri);
    } catch (_) {
        fail("The dedicated test MongoDB URI could not be validated.");
    }
    let confirmedHost;
    let configuredHost;
    try {
        confirmedHost = normalizeConfirmedHost(target.clusterHost);
        configuredHost = normalizeConfirmedHost(process.env.ASTU_TEST_MONGODB_HOST);
    } catch (_) {
        fail("The confirmed test cluster host could not be validated.");
    }
    let pathDatabase;
    try {
        pathDatabase = decodeURIComponent(parsed.pathname.slice(1));
    } catch (_) {
        fail("The dedicated test MongoDB URI could not be validated.");
    }
    const databaseOverrides = [...parsed.searchParams.keys()].filter((name) => name.toLowerCase() === "dbname");
    if (parsed.protocol !== "mongodb+srv:" || parsed.port ||
        parsed.hostname.toLowerCase() !== configuredHost || configuredHost !== confirmedHost ||
        pathDatabase !== DATABASE_NAME || databaseOverrides.length !== 0) {
        fail("The dedicated test MongoDB target does not match the confirmations.");
    }
    return uri;
};

const runSetup = async (args = process.argv.slice(2)) => {
    const target = getConfirmedTarget(args);
    const uri = getValidatedTestUri(target);
    let verified = false;
    try {
        await securityIndexSetup.runTestSecurityIndexSetup(args, uri);
        verified = true;
    } catch (error) {
        console.error(error instanceof SecurityIndexSetupError
            ? error.message
            : "Security index setup failed safely; diagnostic details were withheld.");
        process.exitCode = 1;
    }

    if (verified) {
        console.log("Verified all 17 approved security indexes in the confirmed test database.");
    }
};

if (require.main === module) {
    runSetup().catch(() => {
        console.error("Security index setup failed safely.");
        process.exitCode = 1;
    });
}

module.exports = {
    getConfirmedTarget,
    getValidatedTestUri,
    runSetup
};
