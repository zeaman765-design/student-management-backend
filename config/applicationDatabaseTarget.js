"use strict";

const {
    parseConfirmedTarget,
    parseConfiguredMongoTarget,
    normalizeConfirmedHost
} = require("../scripts/ensureFileIndexes");
const { validateMongoUri } = require("./runtimeConfig");

const APPROVED_APPLICATION_DATABASES = Object.freeze(["express", "astu_dev", "express_pilot"]);
const FORBIDDEN_APPLICATION_DATABASES = Object.freeze(["astu_batch1_test"]);

class ApplicationDatabaseTargetError extends Error {
    constructor(code, message) {
        super(message || "Application database target validation failed.");
        this.name = "ApplicationDatabaseTargetError";
        this.code = code;
    }
}

const isApprovedApplicationDatabase = (databaseName) =>
    typeof databaseName === "string" &&
    APPROVED_APPLICATION_DATABASES.includes(databaseName) &&
    !FORBIDDEN_APPLICATION_DATABASES.includes(databaseName);

const assertApprovedApplicationDatabase = (databaseName) => {
    if (databaseName === "astu_batch1_test") {
        throw new ApplicationDatabaseTargetError(
            "FORBIDDEN_TARGET",
            "The confirmed application database must be express, astu_dev, or express_pilot (refusing to use astu_batch1_test as an application target)."
        );
    }
    if (!isApprovedApplicationDatabase(databaseName)) {
        throw new ApplicationDatabaseTargetError(
            "UNAPPROVED_TARGET",
            `The confirmed application database must be one of: ${APPROVED_APPLICATION_DATABASES.join(", ")}.`
        );
    }
};

/**
 * Validates confirmed CLI target arguments against configured application MongoDB URI.
 * Enforces:
 * 1. Matching --database and --confirm-database flags
 * 2. Matching --cluster-host and --confirm-cluster-host flags
 * 3. Database is in APPROVED_APPLICATION_DATABASES (and never astu_batch1_test)
 * 4. Configured URI matches confirmed target database and host
 * 5. Rejects dbName query overrides and URI fragments
 */
const validateApplicationDatabaseTarget = (args, configuredUri = process.env.MONGODB_URI) => {
    let target;
    try {
        target = parseConfirmedTarget(args);
    } catch (err) {
        if (err instanceof ApplicationDatabaseTargetError) {
            throw err;
        }
        throw new ApplicationDatabaseTargetError(
            "CONFIRMATION_INVALID",
            err.message || "Matching database and cluster-host confirmation arguments are required."
        );
    }

    assertApprovedApplicationDatabase(target.databaseName);

    if (typeof configuredUri !== "string" || !configuredUri.trim()) {
        throw new ApplicationDatabaseTargetError(
            "URI_REQUIRED",
            "The configured application MongoDB target could not be verified."
        );
    }

    try {
        validateMongoUri(configuredUri);
    } catch (_) {
        throw new ApplicationDatabaseTargetError(
            "URI_INVALID",
            "The configured application MongoDB target could not be verified."
        );
    }

    let parsedUri;
    try {
        parsedUri = new URL(configuredUri);
    } catch (_) {
        throw new ApplicationDatabaseTargetError(
            "TARGET_PARSE_FAILED",
            "The configured application MongoDB target could not be verified."
        );
    }

    const databaseOverrides = [...parsedUri.searchParams.keys()]
        .filter((name) => name.toLowerCase() === "dbname");
    if (databaseOverrides.length !== 0 || parsedUri.hash !== "") {
        throw new ApplicationDatabaseTargetError(
            "UNSUPPORTED_OVERRIDE",
            "The configured application MongoDB target has an unsupported override."
        );
    }

    let configuredTarget;
    try {
        configuredTarget = parseConfiguredMongoTarget(configuredUri);
    } catch (_) {
        throw new ApplicationDatabaseTargetError(
            "TARGET_PARSE_FAILED",
            "The configured application MongoDB target could not be verified."
        );
    }

    let confirmedHost;
    try {
        confirmedHost = normalizeConfirmedHost(target.clusterHost);
    } catch (_) {
        throw new ApplicationDatabaseTargetError(
            "HOST_INVALID",
            "The confirmed application cluster host could not be validated."
        );
    }

    if (configuredTarget.databaseName !== target.databaseName ||
        configuredTarget.clusterHost !== confirmedHost) {
        throw new ApplicationDatabaseTargetError(
            "TARGET_MISMATCH",
            "The configured application target does not match the confirmations."
        );
    }

    return Object.freeze({
        databaseName: target.databaseName,
        clusterHost: confirmedHost,
        uri: configuredUri
    });
};

module.exports = {
    APPROVED_APPLICATION_DATABASES,
    FORBIDDEN_APPLICATION_DATABASES,
    ApplicationDatabaseTargetError,
    isApprovedApplicationDatabase,
    assertApprovedApplicationDatabase,
    validateApplicationDatabaseTarget
};
