const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const integrationFile = path.join(__dirname, "studentVerification.integration.test.js");
const runnerFile = path.join(__dirname, "runStudentVerificationIntegration.js");

test("student-verification integration tests require an explicit opt-in before setup", () => {
    assert.ok(fs.existsSync(integrationFile), "the integration test file must exist");
    assert.ok(fs.existsSync(runnerFile), "the dedicated integration runner must exist");

    const source = fs.readFileSync(integrationFile, "utf8");
    const guardIndex = source.indexOf('process.env[OPT_IN_ENV] === "1"');
    const dotenvIndex = source.indexOf('require("dotenv").config()');
    const connectIndex = source.indexOf("connectTestDatabase");
    const modelIndex = source.indexOf('require("../models/student")');

    assert.ok(guardIndex >= 0, "the opt-in guard must be present");
    assert.ok(dotenvIndex > guardIndex, "dotenv must load only after the opt-in guard");
    assert.ok(connectIndex > guardIndex, "the test database helper must load only after the opt-in guard");
    assert.ok(modelIndex > guardIndex, "models must load only after the opt-in guard");
});
