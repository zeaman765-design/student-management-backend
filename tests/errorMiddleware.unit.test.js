const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createErrorHandler } = require("../middleware/errorMiddleware");
const { getValidationErrorMessage } = require("../services/safeErrorMessages");

const response = () => ({
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
});

test("production error responses and diagnostics omit internal details", () => {
    const logged = [];
    const handler = createErrorHandler({
        logger: { error: (...args) => logged.push(args) },
        environment: { NODE_ENV: "production" }
    });
    const res = response();
    handler(Object.assign(new Error("Mongo failed at C:\\secret\\file; password=hunter2"), {
        name: "MongoServerError", statusCode: 500,
        stack: "private stack C:\\secret\\file"
    }), {}, res, () => {});

    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { message: "Internal server error" });
    const diagnostic = JSON.stringify(logged);
    assert.doesNotMatch(diagnostic, /Mongo failed|C:\\secret|hunter2|private stack/);
    assert.match(diagnostic, /UnhandledError/);
});

test("production preserves safe status classes without returning the original error message", () => {
    const handler = createErrorHandler({ logger: { error() {} }, environment: { NODE_ENV: "production" } });
    const res = response();
    handler(Object.assign(new Error("C:\\private\\file path"), { statusCode: 409 }), {}, res, () => {});
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.body, { message: "The request conflicts with current data" });
});

test("CastError keeps the established safe invalid-ID response", () => {
    const handler = createErrorHandler({ logger: { error() {} }, environment: { NODE_ENV: "production" } });
    const res = response();
    handler(Object.assign(new Error("internal cast detail"), { name: "CastError" }), {}, res, () => {});
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { message: "Invalid ID" });
});

test("production validation errors do not echo submitted values", () => {
    const error = { errors: { name: { message: "Path name contains private student data" } } };
    assert.equal(getValidationErrorMessage(error, { NODE_ENV: "production" }), "Invalid request data");
    assert.equal(getValidationErrorMessage(error, { NODE_ENV: "development" }), "Path name contains private student data");
});
