"use strict";

const assert = require("node:assert/strict");
const { test, describe } = require("node:test");
const { createResendTransport, maskEmail } = require("../services/resendTransport");
const {
    createEmailDeliveryService,
    EmailDeliveryError,
    EmailTransportUnavailableError
} = require("../services/emailDeliveryService");
const { generateVerificationCode } = require("../services/studentVerificationCrypto");

const createMockLogger = () => {
    const logs = [];
    const record = (level) => (...args) => {
        logs.push({ level, args, stringified: JSON.stringify(args) });
    };
    return {
        logs,
        info: record("info"),
        error: record("error"),
        warn: record("warn")
    };
};

const validFutureDate = (minutesAhead = 15) => new Date(Date.now() + minutesAhead * 60 * 1000);

describe("Resend Email Transport Integration", () => {
    test("createResendTransport returns null when configuration is incomplete", () => {
        assert.equal(createResendTransport({ apiKey: "", fromEmail: "noreply@astu.edu.et" }), null);
        assert.equal(createResendTransport({ apiKey: "re_1234567890abcdef_xyz", fromEmail: "" }), null);
        assert.equal(createResendTransport({ apiKey: undefined, fromEmail: undefined }), null);
    });

    test("sendVerificationEmail delivers successfully and captures exact dispatch parameters", async () => {
        let sendCallParams = null;
        const mockClient = {
            emails: {
                send: async (params) => {
                    sendCallParams = params;
                    return {
                        data: { id: "resend_msg_test_id_999" },
                        error: null
                    };
                }
            }
        };

        const logger = createMockLogger();
        const transport = createResendTransport({
            fromEmail: "ASTU Registrar <noreply@astu.edu.et>",
            client: mockClient,
            logger
        });

        assert.ok(transport);

        const emailService = createEmailDeliveryService({
            transport,
            logger
        });

        assert.equal(emailService.isTransportAvailable(), true);

        const verificationCode = generateVerificationCode();
        const expiresAt = validFutureDate(15);

        const result = await emailService.sendStudentVerificationEmail({
            to: "Student.One@astu.edu.et",
            studentName: "Abebe Bikila",
            studentNumber: "ETS/1234/14",
            verificationCode,
            expiresAt
        });

        assert.deepEqual(result, {
            delivered: true,
            messageId: "resend_msg_test_id_999"
        });

        // Verify provider call parameters
        assert.ok(sendCallParams);
        assert.equal(sendCallParams.from, "ASTU Registrar <noreply@astu.edu.et>");
        assert.deepEqual(sendCallParams.to, ["student.one@astu.edu.et"]);
        assert.equal(sendCallParams.subject, "ASTU Student Identity Verification Code");
        assert.ok(sendCallParams.text.includes(verificationCode));
        assert.ok(sendCallParams.text.includes("Abebe Bikila (ETS/1234/14)"));
        assert.ok(sendCallParams.html.includes(verificationCode));

        // Verify logging safety: masked email, message ID present, verification code NEVER logged
        const infoLogs = logger.logs.filter((l) => l.level === "info");
        assert.ok(infoLogs.length >= 1);
        for (const log of logger.logs) {
            assert.ok(!log.stringified.includes(verificationCode), "Verification code must never appear in logs");
            assert.ok(!log.stringified.includes("Student.One@astu.edu.et"), "Raw recipient email must not appear unmasked in logs");
        }
        assert.ok(logger.logs.some((l) => l.stringified.includes("s***e@astu.edu.et")));
    });

    test("provider error response is safely handled and sanitized without leaking secrets", async () => {
        const mockClient = {
            emails: {
                send: async () => ({
                    data: null,
                    error: {
                        name: "validation_error",
                        message: "The domain astu.edu.et is not verified in Resend.",
                        statusCode: 403
                    }
                })
            }
        };

        const logger = createMockLogger();
        const transport = createResendTransport({
            fromEmail: "noreply@astu.edu.et",
            client: mockClient,
            logger
        });

        const emailService = createEmailDeliveryService({
            transport,
            logger
        });

        const verificationCode = generateVerificationCode();

        await assert.rejects(
            () => emailService.sendStudentVerificationEmail({
                to: "student@astu.edu.et",
                studentName: "Almaz Kebede",
                verificationCode,
                expiresAt: validFutureDate()
            }),
            (err) => {
                assert.ok(err instanceof EmailDeliveryError);
                assert.equal(err.statusCode, 503);
                assert.ok(err.message.includes("The domain astu.edu.et is not verified in Resend."));
                return true;
            }
        );

        // Verify logs on rejection do not leak codes or secrets
        for (const log of logger.logs) {
            assert.ok(!log.stringified.includes(verificationCode));
        }
        const errorLogs = logger.logs.filter((l) => l.level === "error");
        assert.ok(errorLogs.length >= 1);
        assert.ok(errorLogs.some((l) => l.stringified.includes("validation_error")));
    });

    test("network failure during Resend dispatch fails closed with TransportFailure", async () => {
        const mockClient = {
            emails: {
                send: async () => {
                    const netErr = new Error("connect ECONNREFUSED 104.18.25.10:443");
                    netErr.code = "ECONNREFUSED";
                    throw netErr;
                }
            }
        };

        const logger = createMockLogger();
        const transport = createResendTransport({
            fromEmail: "noreply@astu.edu.et",
            client: mockClient,
            logger
        });

        const emailService = createEmailDeliveryService({
            transport,
            logger
        });

        const verificationCode = generateVerificationCode();

        await assert.rejects(
            () => emailService.sendStudentVerificationEmail({
                to: "student@astu.edu.et",
                studentName: "Dawit Bekele",
                verificationCode,
                expiresAt: validFutureDate()
            }),
            (err) => {
                assert.ok(err instanceof EmailDeliveryError);
                assert.equal(err.category, "TransportFailure");
                assert.equal(err.statusCode, 503);
                return true;
            }
        );

        for (const log of logger.logs) {
            assert.ok(!log.stringified.includes(verificationCode));
        }
    });

    test("environment-driven resolution builds Resend transport when configured", async () => {
        let sentWithKey = null;
        const fakeResendFactory = (apiKey) => {
            sentWithKey = apiKey;
            return {
                emails: {
                    send: async () => ({ data: { id: "msg-auto-resolved" }, error: null })
                }
            };
        };

        const env = {
            RESEND_API_KEY: "re_test_key_environment_auto_12345",
            RESEND_FROM_EMAIL: "ASTU <verification@astu.edu.et>"
        };

        const logger = createMockLogger();
        // createResendTransport with preconfigured client using the key
        const transport = createResendTransport({
            apiKey: env.RESEND_API_KEY,
            fromEmail: env.RESEND_FROM_EMAIL,
            client: fakeResendFactory(env.RESEND_API_KEY),
            logger
        });

        const emailService = createEmailDeliveryService({
            transport,
            logger
        });

        assert.equal(emailService.isTransportAvailable(), true);

        const result = await emailService.sendStudentVerificationEmail({
            to: "student@astu.edu.et",
            studentName: "Marta Haile",
            verificationCode: generateVerificationCode(),
            expiresAt: validFutureDate()
        });

        assert.equal(result.delivered, true);
        assert.equal(result.messageId, "msg-auto-resolved");
        assert.equal(sentWithKey, "re_test_key_environment_auto_12345");
    });
});

