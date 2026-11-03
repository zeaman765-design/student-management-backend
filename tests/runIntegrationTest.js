const { spawn } = require("node:child_process");
const path = require("node:path");

const TARGETS = Object.freeze({
    "batch1": {
        testFile: "batch1.integration.test.js",
        optInFlag: "ASTU_RUN_BATCH1_INTEGRATION"
    },
    "user-deletion": {
        testFile: "userDeletionLastAdmin.integration.test.js",
        optInFlag: "ASTU_RUN_USER_DELETION_INTEGRATION"
    },
    "student-lifecycle": {
        testFile: "studentLifecycle.integration.test.js",
        optInFlag: "ASTU_RUN_STUDENT_LIFECYCLE_INTEGRATION"
    },
    "student-verification": {
        testFile: "studentVerification.integration.test.js",
        optInFlag: "ASTU_RUN_STUDENT_VERIFICATION_INTEGRATION"
    }
});

const runIntegrationTest = (targetName) => {
    const target = TARGETS[targetName];
    if (!target) {
        console.error(
            `Unknown integration target: ${targetName || "(missing)"}. ` +
            `Expected one of: ${Object.keys(TARGETS).join(", ")}`
        );
        process.exitCode = 1;
        return;
    }

    const child = spawn(process.execPath, ["--test", path.join(__dirname, target.testFile)], {
        stdio: "inherit",
        env: {
            ...process.env,
            [target.optInFlag]: "1"
        }
    });

    child.on("error", (error) => {
        console.error(`Unable to start the ${targetName} integration test runner:`, error.message);
        process.exitCode = 1;
    });

    child.on("exit", (code, signal) => {
        if (signal) {
            console.error(`${targetName} integration test runner exited on ${signal}.`);
            process.exitCode = 1;
            return;
        }
        process.exitCode = code ?? 1;
    });
};

if (require.main === module) {
    runIntegrationTest(process.argv[2]);
}

module.exports = { TARGETS, runIntegrationTest };
