"use strict";

const assert = require("node:assert/strict");
const { test, describe } = require("node:test");
const mongoose = require("mongoose");
const { readFlags, verifyTarget } = require("../scripts/provisionAuthorizationData");

describe("Authorization Provisioning Target Validation", () => {
    const formerClusterHost = "cluster0.ijc5frb.mongodb.net";
    const newProductionHost = "astu-production-cluster.abc123xyz.mongodb.net";

    test("accepts a valid hostname different from the former hardcoded hostname", () => {
        const args = [
            "--database", "express",
            "--confirm-database", "express",
            "--cluster-host", newProductionHost,
            "--confirm-cluster-host", newProductionHost
        ];
        const flags = readFlags(args);
        assert.equal(flags["--database"], "express");
        assert.equal(flags["--cluster-host"], newProductionHost);

        const configuredUri = `mongodb+srv://app_user:strong_password_here_12345@${newProductionHost}/express?retryWrites=true&w=majority`;
        assert.doesNotThrow(() => verifyTarget(flags, configuredUri));
    });

    test("accepts the former cluster hostname as well when matching URI", () => {
        const args = [
            "--database", "express",
            "--confirm-database", "express",
            "--cluster-host", formerClusterHost,
            "--confirm-cluster-host", formerClusterHost
        ];
        const flags = readFlags(args);
        const configuredUri = `mongodb+srv://app_user:strong_password_here_12345@${formerClusterHost}/express?retryWrites=true&w=majority`;
        assert.doesNotThrow(() => verifyTarget(flags, configuredUri));
    });

    test("fails when --cluster-host or --confirm-cluster-host is missing", () => {
        assert.throws(
            () => readFlags(["--database", "express", "--confirm-database", "express", "--cluster-host", newProductionHost]),
            (err) => err.message.includes("Missing or incorrect confirmation: --confirm-cluster-host")
        );

        assert.throws(
            () => readFlags(["--database", "express", "--confirm-database", "express", "--confirm-cluster-host", newProductionHost]),
            (err) => err.message.includes("Missing or incorrect confirmation: --cluster-host")
        );
    });

    test("fails when --cluster-host and --confirm-cluster-host do not match", () => {
        assert.throws(
            () => readFlags([
                "--database", "express",
                "--confirm-database", "express",
                "--cluster-host", newProductionHost,
                "--confirm-cluster-host", formerClusterHost
            ]),
            (err) => err.message.includes("Missing or incorrect confirmation: --cluster-host")
        );
    });

    test("fails when confirmed cluster-host does not match the configured URI host", () => {
        const args = [
            "--database", "express",
            "--confirm-database", "express",
            "--cluster-host", newProductionHost,
            "--confirm-cluster-host", newProductionHost
        ];
        const flags = readFlags(args);
        const mismatchedUri = `mongodb+srv://app_user:strong_password_here_12345@${formerClusterHost}/express?retryWrites=true&w=majority`;

        assert.throws(
            () => verifyTarget(flags, mismatchedUri),
            (err) => err.message.includes("MongoDB cluster does not match the confirmed target")
        );
    });

    test("fails when confirmed database does not match the configured URI database", () => {
        const args = [
            "--database", "express",
            "--confirm-database", "express",
            "--cluster-host", newProductionHost,
            "--confirm-cluster-host", newProductionHost
        ];
        const flags = readFlags(args);
        const mismatchedDbUri = `mongodb+srv://app_user:strong_password_here_12345@${newProductionHost}/astu_dev?retryWrites=true&w=majority`;

        assert.throws(
            () => verifyTarget(flags, mismatchedDbUri),
            (err) => err.message.includes("MongoDB database does not match the confirmed target")
        );
    });

    test("fails when database confirmation is missing or mismatched", () => {
        assert.throws(
            () => readFlags([
                "--database", "express",
                "--confirm-database", "astu_dev",
                "--cluster-host", newProductionHost,
                "--confirm-cluster-host", newProductionHost
            ]),
            (err) => err.message.includes("Missing or incorrect confirmation: --database")
        );
    });

    test("strictly rejects the forbidden astu_batch1_test database", () => {
        assert.throws(
            () => readFlags([
                "--database", "astu_batch1_test",
                "--confirm-database", "astu_batch1_test",
                "--cluster-host", newProductionHost,
                "--confirm-cluster-host", newProductionHost
            ]),
            (err) => err.message.includes("Missing or incorrect confirmation: --database")
        );
    });

    test("rejects malformed URI or malformed hostname", () => {
        // Malformed cluster host in flags
        assert.throws(
            () => readFlags([
                "--database", "express",
                "--confirm-database", "express",
                "--cluster-host", "bad host with spaces",
                "--confirm-cluster-host", "bad host with spaces"
            ]),
            (err) => err.message.includes("Missing or incorrect confirmation: --cluster-host")
        );

        const validFlags = readFlags([
            "--database", "express",
            "--confirm-database", "express",
            "--cluster-host", newProductionHost,
            "--confirm-cluster-host", newProductionHost
        ]);

        // Malformed URI
        for (const badUri of ["not-a-uri", "http://localhost/express", "mongodb://", ""]) {
            assert.throws(
                () => verifyTarget(validFlags, badUri),
                (err) => err.message.includes("MONGODB_URI") || err.message.includes("verified") || err.name === "RuntimeConfigurationError"
            );
        }

        // URI with unsupported dbName override
        const overrideUri = `mongodb+srv://app_user:strong_password_here_12345@${newProductionHost}/express?dbName=other`;
        assert.throws(
            () => verifyTarget(validFlags, overrideUri),
            (err) => err.message.includes("could not be verified") || err.message.includes("unsupported")
        );
    });

    test("verifies database remains disconnected throughout target validation", () => {
        assert.equal(mongoose.connection.readyState, 0);
    });
});

