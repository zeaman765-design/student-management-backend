"use strict";

const { spawn } = require("node:child_process");
const path = require("node:path");

const testFile = "studentVerification.integration.test.js";
const optInFlag = "ASTU_RUN_STUDENT_VERIFICATION_INTEGRATION";

const runStudentVerificationIntegration = () => {
    const child = spawn(process.execPath, ["--test", path.join(__dirname, testFile)], {
        stdio: "inherit",
        env: {
            ...process.env,
            [optInFlag]: "1"
        }
    });

    child.on("error", (error) => {
        console.error("Unable to start the student-verification integration test runner:", error.message);
        process.exitCode = 1;
    });

    child.on("exit", (code, signal) => {
        if (signal) {
            console.error(`Student-verification integration test runner exited on ${signal}.`);
            process.exitCode = 1;
            return;
        }
        process.exitCode = code ?? 1;
    });
};

if (require.main === module) {
    runStudentVerificationIntegration();
}

module.exports = { runStudentVerificationIntegration };
