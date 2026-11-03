"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
    APPROVED_APPLICATION_DATABASES,
    FORBIDDEN_APPLICATION_DATABASES,
    ApplicationDatabaseTargetError,
    isApprovedApplicationDatabase,
    assertApprovedApplicationDatabase,
    validateApplicationDatabaseTarget
} = require("../config/applicationDatabaseTarget");

test("APPROVED_APPLICATION_DATABASES contains express, astu_dev, and express_pilot", () => {
    assert.deepEqual([...APPROVED_APPLICATION_DATABASES], ["express", "astu_dev", "express_pilot"]);
    assert.deepEqual([...FORBIDDEN_APPLICATION_DATABASES], ["astu_batch1_test"]);
});

test("isApprovedApplicationDatabase validates targets correctly", () => {
    assert.equal(isApprovedApplicationDatabase("express"), true);
    assert.equal(isApprovedApplicationDatabase("astu_dev"), true);
    assert.equal(isApprovedApplicationDatabase("express_pilot"), true);
    assert.equal(isApprovedApplicationDatabase("astu_batch1_test"), false);
    assert.equal(isApprovedApplicationDatabase("random_db"), false);
    assert.equal(isApprovedApplicationDatabase(""), false);
    assert.equal(isApprovedApplicationDatabase(null), false);
    assert.equal(isApprovedApplicationDatabase(undefined), false);
});

test("assertApprovedApplicationDatabase permits express, astu_dev, and express_pilot", () => {
    assert.doesNotThrow(() => assertApprovedApplicationDatabase("express"));
    assert.doesNotThrow(() => assertApprovedApplicationDatabase("astu_dev"));
    assert.doesNotThrow(() => assertApprovedApplicationDatabase("express_pilot"));
});

test("assertApprovedApplicationDatabase explicitly rejects astu_batch1_test with FORBIDDEN_TARGET", () => {
    assert.throws(
        () => assertApprovedApplicationDatabase("astu_batch1_test"),
        (err) => err instanceof ApplicationDatabaseTargetError && err.code === "FORBIDDEN_TARGET"
    );
});

test("assertApprovedApplicationDatabase rejects unapproved targets with UNAPPROVED_TARGET", () => {
    assert.throws(
        () => assertApprovedApplicationDatabase("other_db"),
        (err) => err instanceof ApplicationDatabaseTargetError && err.code === "UNAPPROVED_TARGET"
    );
    assert.throws(
        () => assertApprovedApplicationDatabase("test"),
        (err) => err instanceof ApplicationDatabaseTargetError && err.code === "UNAPPROVED_TARGET"
    );
});

test("validateApplicationDatabaseTarget accepts valid express, astu_dev, and express_pilot targets", () => {
    const validExpressArgs = [
        "--database", "express",
        "--confirm-database", "express",
        "--cluster-host", "mongo.test.invalid",
        "--confirm-cluster-host", "mongo.test.invalid"
    ];
    const validExpressUri = "mongodb+srv://user:pass@mongo.test.invalid/express";
    const expressTarget = validateApplicationDatabaseTarget(validExpressArgs, validExpressUri);
    assert.equal(expressTarget.databaseName, "express");
    assert.equal(expressTarget.clusterHost, "mongo.test.invalid");

    const validDevArgs = [
        "--database", "astu_dev",
        "--confirm-database", "astu_dev",
        "--cluster-host", "mongo.test.invalid",
        "--confirm-cluster-host", "mongo.test.invalid"
    ];
    const validDevUri = "mongodb+srv://user:pass@mongo.test.invalid/astu_dev";
    const devTarget = validateApplicationDatabaseTarget(validDevArgs, validDevUri);
    assert.equal(devTarget.databaseName, "astu_dev");
    assert.equal(devTarget.clusterHost, "mongo.test.invalid");

    const validPilotArgs = [
        "--database", "express_pilot",
        "--confirm-database", "express_pilot",
        "--cluster-host", "mongo.test.invalid",
        "--confirm-cluster-host", "mongo.test.invalid"
    ];
    const validPilotUri = "mongodb+srv://user:pass@mongo.test.invalid/express_pilot";
    const pilotTarget = validateApplicationDatabaseTarget(validPilotArgs, validPilotUri);
    assert.equal(pilotTarget.databaseName, "express_pilot");
    assert.equal(pilotTarget.clusterHost, "mongo.test.invalid");
});

test("validateApplicationDatabaseTarget rejects astu_batch1_test as application target", () => {
    const testArgs = [
        "--database", "astu_batch1_test",
        "--confirm-database", "astu_batch1_test",
        "--cluster-host", "mongo.test.invalid",
        "--confirm-cluster-host", "mongo.test.invalid"
    ];
    const testUri = "mongodb+srv://user:pass@mongo.test.invalid/astu_batch1_test";
    assert.throws(
        () => validateApplicationDatabaseTarget(testArgs, testUri),
        (err) => err instanceof ApplicationDatabaseTargetError && err.code === "FORBIDDEN_TARGET"
    );
});

test("validateApplicationDatabaseTarget rejects unapproved database targets", () => {
    const unapprovedArgs = [
        "--database", "unapproved_db",
        "--confirm-database", "unapproved_db",
        "--cluster-host", "mongo.test.invalid",
        "--confirm-cluster-host", "mongo.test.invalid"
    ];
    const unapprovedUri = "mongodb+srv://user:pass@mongo.test.invalid/unapproved_db";
    assert.throws(
        () => validateApplicationDatabaseTarget(unapprovedArgs, unapprovedUri),
        (err) => err instanceof ApplicationDatabaseTargetError && err.code === "UNAPPROVED_TARGET"
    );
});

test("validateApplicationDatabaseTarget rejects mismatched URI and confirmation", () => {
    const args = [
        "--database", "astu_dev",
        "--confirm-database", "astu_dev",
        "--cluster-host", "mongo.test.invalid",
        "--confirm-cluster-host", "mongo.test.invalid"
    ];
    // URI points to express, but confirmations specify astu_dev
    const uri = "mongodb+srv://user:pass@mongo.test.invalid/express";
    assert.throws(
        () => validateApplicationDatabaseTarget(args, uri),
        (err) => err instanceof ApplicationDatabaseTargetError && err.code === "TARGET_MISMATCH"
    );
});

test("validateApplicationDatabaseTarget rejects host mismatches", () => {
    const args = [
        "--database", "astu_dev",
        "--confirm-database", "astu_dev",
        "--cluster-host", "mongo.test.invalid",
        "--confirm-cluster-host", "mongo.test.invalid"
    ];
    const uri = "mongodb+srv://user:pass@other.test.invalid/astu_dev";
    assert.throws(
        () => validateApplicationDatabaseTarget(args, uri),
        (err) => err instanceof ApplicationDatabaseTargetError && err.code === "TARGET_MISMATCH"
    );
});

test("validateApplicationDatabaseTarget rejects dbName query overrides and fragments", () => {
    const args = [
        "--database", "astu_dev",
        "--confirm-database", "astu_dev",
        "--cluster-host", "mongo.test.invalid",
        "--confirm-cluster-host", "mongo.test.invalid"
    ];
    assert.throws(
        () => validateApplicationDatabaseTarget(args, "mongodb+srv://user:pass@mongo.test.invalid/astu_dev?dbName=express"),
        (err) => err instanceof ApplicationDatabaseTargetError && err.code === "UNSUPPORTED_OVERRIDE"
    );
    assert.throws(
        () => validateApplicationDatabaseTarget(args, "mongodb+srv://user:pass@mongo.test.invalid/astu_dev#frag"),
        (err) => err instanceof ApplicationDatabaseTargetError && err.code === "UNSUPPORTED_OVERRIDE"
    );
});

