const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const integrationFile = path.join(__dirname, "userDeletionLastAdmin.integration.test.js");
const batch1File = path.join(__dirname, "batch1.integration.test.js");
const runnerFile = path.join(__dirname, "runUserDeletionIntegration.js");
const genericRunnerFile = path.join(__dirname, "runIntegrationTest.js");
const packageJson = require("../package.json");
const { TARGETS } = require("./runIntegrationTest");

test("user-deletion integration tests require an explicit opt-in before setup", () => {
    const source = fs.readFileSync(integrationFile, "utf8");
    const guardIndex = source.indexOf('process.env[OPT_IN_ENV] === "1"');
    const dotenvIndex = source.indexOf('require("dotenv").config()');
    const connectIndex = source.indexOf("connectTestDatabase");
    const modelIndex = source.indexOf('require("../models/User")');

    assert.ok(guardIndex >= 0, "the opt-in guard must be present");
    assert.ok(dotenvIndex > guardIndex, "dotenv must load only after the opt-in guard");
    assert.ok(connectIndex > guardIndex, "the test database helper must load only after the opt-in guard");
    assert.ok(modelIndex > guardIndex, "models must load only after the opt-in guard");

    assert.ok(fs.existsSync(runnerFile), "the dedicated integration runner must exist");
    assert.match(packageJson.scripts["test:integration:user-deletion"],
        /tests\/runUserDeletionIntegration\.js$/);
});

test("Batch 1 integration tests require an explicit opt-in before setup", () => {
    const source = fs.readFileSync(batch1File, "utf8");
    const guardIndex = source.indexOf('process.env[OPT_IN_ENV] === "1"');
    const dotenvIndex = source.indexOf('require("dotenv").config()');
    const connectIndex = source.indexOf("connectTestDatabase");
    const modelIndex = source.indexOf('require("../models/AcademicYear")');

    assert.ok(guardIndex >= 0, "the opt-in guard must be present");
    assert.ok(dotenvIndex > guardIndex, "dotenv must load only after the opt-in guard");
    assert.ok(connectIndex > guardIndex, "the test database helper must load only after the opt-in guard");
    assert.ok(modelIndex > guardIndex, "models must load only after the opt-in guard");

    assert.ok(fs.existsSync(genericRunnerFile), "the shared integration runner must exist");
    assert.match(packageJson.scripts["test:integration:batch1"],
        /tests\/runIntegrationTest\.js batch1$/);
    assert.deepEqual(TARGETS.batch1, {
        testFile: "batch1.integration.test.js",
        optInFlag: "ASTU_RUN_BATCH1_INTEGRATION"
    });
});
