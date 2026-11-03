"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const {
    createEmailDeliveryService,
    sendStudentVerificationEmail,
    isTransportAvailable,
    EmailDeliveryError,
    EmailTransportUnavailableError,
    maskEmail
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

// ============================================================================
// 1. maskEmail helper tests
// ============================================================================
test("maskEmail masks local parts while preserving domain and preventing full PII disclosure", () => {
    assert.equal(maskEmail("john.doe@astu.edu.et"), "j***e@astu.edu.et");
    assert.equal(maskEmail("ab@example.com"), "a*@example.com");
    assert.equal(maskEmail("a@example.com"), "a*@example.com");
    assert.equal(maskEmail("  USER@DOMAIN.ORG  "), "u***r@domain.org");
    assert.equal(maskEmail("invalid-email"), "unknown");
    assert.equal(maskEmail(null), "unknown");
    assert.equal(maskEmail(undefined), "unknown");
});

// ============================================================================
// 2. Unconfigured / missing transport safety
// ============================================================================
test("unconfigured delivery service fails closed and never claims delivery", async () => {
    const logger = createMockLogger();
    const service = createEmailDeliveryService({ transport: null, logger });

    assert.equal(service.isTransportAvailable(), false);
    assert.equal(isTransportAvailable(), false);

    await assert.rejects(
        () => service.sendStudentVerificationEmail({
            to: "student@astu.edu.et",
            studentName: "Abebe Kebede",
            verificationCode: generateVerificationCode(),
            expiresAt: validFutureDate()
        }),
        (err) => {
            assert.ok(err instanceof EmailTransportUnavailableError);
            assert.equal(err.statusCode, 503);
            assert.equal(err.category, "TransportUnavailable");
            return true;
        }
    );

    // Verify default exported function also fails closed
    await assert.rejects(
        () => sendStudentVerificationEmail({
            to: "student@astu.edu.et",
            studentName: "Abebe Kebede",
            verificationCode: generateVerificationCode(),
            expiresAt: validFutureDate()
        }),
        EmailTransportUnavailableError
    );
});

// ============================================================================
// 3. Dispatch parameter validation
// ============================================================================
test("sendStudentVerificationEmail strictly validates all dispatch parameters", async () => {
    const logger = createMockLogger();
    const service = createEmailDeliveryService({
        transport: async () => ({ delivered: true }),
        logger
    });
    const validCode = generateVerificationCode();
    const validExpiry = validFutureDate();

    // Invalid 'to'
    await assert.rejects(
        () => service.sendStudentVerificationEmail({ to: "", studentName: "Abebe", verificationCode: validCode, expiresAt: validExpiry }),
        /Recipient email address is invalid or missing/
    );
    await assert.rejects(
        () => service.sendStudentVerificationEmail({ to: "not-an-email", studentName: "Abebe", verificationCode: validCode, expiresAt: validExpiry }),
        /Recipient email address is invalid or missing/
    );
    await assert.rejects(
        () => service.sendStudentVerificationEmail({ to: null, studentName: "Abebe", verificationCode: validCode, expiresAt: validExpiry }),
        /Recipient email address is invalid or missing/
    );

    // Invalid 'studentName'
    await assert.rejects(
        () => service.sendStudentVerificationEmail({ to: "student@astu.edu.et", studentName: "", verificationCode: validCode, expiresAt: validExpiry }),
        /Student name is required/
    );
    await assert.rejects(
        () => service.sendStudentVerificationEmail({ to: "student@astu.edu.et", studentName: "   ", verificationCode: validCode, expiresAt: validExpiry }),
        /Student name is required/
    );

    // Invalid 'verificationCode'
    await assert.rejects(
        () => service.sendStudentVerificationEmail({ to: "student@astu.edu.et", studentName: "Abebe", verificationCode: "too-short", expiresAt: validExpiry }),
        /Verification code format is invalid/
    );
    await assert.rejects(
        () => service.sendStudentVerificationEmail({ to: "student@astu.edu.et", studentName: "Abebe", verificationCode: null, expiresAt: validExpiry }),
        /Verification code format is invalid/
    );

    // Invalid 'expiresAt'
    await assert.rejects(
        () => service.sendStudentVerificationEmail({ to: "student@astu.edu.et", studentName: "Abebe", verificationCode: validCode, expiresAt: new Date(Date.now() - 1000) }),
        /Expiration timestamp must be a valid future Date/
    );
    await assert.rejects(
        () => service.sendStudentVerificationEmail({ to: "student@astu.edu.et", studentName: "Abebe", verificationCode: validCode, expiresAt: "2026-10-30" }),
        /Expiration timestamp must be a valid future Date/
    );
    await assert.rejects(
        () => service.sendStudentVerificationEmail({ to: "student@astu.edu.et", studentName: "Abebe", verificationCode: validCode, expiresAt: new Date(NaN) }),
        /Expiration timestamp must be a valid future Date/
    );
});

// ============================================================================
// 4. Mocked delivery success with sendVerificationEmail interface
// ============================================================================
test("sendStudentVerificationEmail succeeds with transport.sendVerificationEmail", async () => {
    let captured = null;
    const mockTransport = {
        sendVerificationEmail: async (params) => {
            captured = params;
            return { delivered: true, messageId: "ses-msg-12345" };
        }
    };
    const logger = createMockLogger();
    const service = createEmailDeliveryService({ transport: mockTransport, logger });
    const code = generateVerificationCode();
    const expiresAt = validFutureDate();

    const result = await service.sendStudentVerificationEmail({
        to: "Student.One@astu.edu.et",
        studentName: "Student One",
        studentNumber: "UGR/1234/15",
        verificationCode: code,
        expiresAt
    });

    assert.deepEqual(result, { delivered: true, messageId: "ses-msg-12345" });
    assert.equal(captured.to, "student.one@astu.edu.et");
    assert.equal(captured.studentName, "Student One");
    assert.equal(captured.studentNumber, "UGR/1234/15");
    assert.equal(captured.verificationCode, code);
    assert.match(captured.text, new RegExp(code));
    assert.match(captured.html, new RegExp(code));
    assert.match(captured.subject, /Verification Code/);
});

// ============================================================================
// 5. Mocked delivery success with sendMail (Nodemailer-style) interface
// ============================================================================
test("sendStudentVerificationEmail succeeds with transport.sendMail", async () => {
    let captured = null;
    const mockTransport = {
        sendMail: async (params) => {
            captured = params;
            return { delivered: true, messageId: "smtp-789" };
        }
    };
    const logger = createMockLogger();
    const service = createEmailDeliveryService({ transport: mockTransport, logger });
    const code = generateVerificationCode();
    const expiresAt = validFutureDate();

    const result = await service.sendStudentVerificationEmail({
        to: "student@astu.edu.et",
        studentName: "Jane Doe",
        verificationCode: code,
        expiresAt
    });

    assert.deepEqual(result, { delivered: true, messageId: "smtp-789" });
    assert.equal(captured.to, "student@astu.edu.et");
    assert.match(captured.subject, /ASTU Student Identity Verification Code/);
    assert.match(captured.text, /Dear Jane Doe,/);
    assert.match(captured.text, new RegExp(code));
    assert.match(captured.html, new RegExp(code));
});

// ============================================================================
// 6. Mocked delivery with function transport
// ============================================================================
test("sendStudentVerificationEmail succeeds with function transport", async () => {
    const logger = createMockLogger();
    const service = createEmailDeliveryService({
        transport: async () => ({ delivered: true }),
        logger
    });
    const code = generateVerificationCode();

    const result = await service.sendStudentVerificationEmail({
        to: "student@astu.edu.et",
        studentName: "John Smith",
        verificationCode: code,
        expiresAt: validFutureDate()
    });

    assert.equal(result.delivered, true);
    assert.equal(result.messageId, undefined);
});

// ============================================================================
// 7. Provider failure handling
// ============================================================================
test("provider rejection or thrown error maps to EmailDeliveryError and never reports delivered:true", async () => {
    const logger = createMockLogger();

    // Case A: Transport throws network error
    const failingTransportA = {
        sendVerificationEmail: async () => {
            const err = new Error("Connection refused to mail server");
            err.code = "ECONNREFUSED";
            throw err;
        }
    };
    const serviceA = createEmailDeliveryService({ transport: failingTransportA, logger });

    await assert.rejects(
        () => serviceA.sendStudentVerificationEmail({
            to: "student@astu.edu.et",
            studentName: "Abebe",
            verificationCode: generateVerificationCode(),
            expiresAt: validFutureDate()
        }),
        (err) => {
            assert.ok(err instanceof EmailDeliveryError);
            assert.equal(err.statusCode, 503);
            assert.equal(err.category, "TransportFailure");
            return true;
        }
    );

    // Case B: Transport returns { delivered: false, error: "Mailbox does not exist" }
    const failingTransportB = async () => ({ delivered: false, error: "Mailbox does not exist" });
    const serviceB = createEmailDeliveryService({ transport: failingTransportB, logger });

    await assert.rejects(
        () => serviceB.sendStudentVerificationEmail({
            to: "student@astu.edu.et",
            studentName: "Abebe",
            verificationCode: generateVerificationCode(),
            expiresAt: validFutureDate()
        }),
        (err) => {
            assert.ok(err instanceof EmailDeliveryError);
            assert.equal(err.message, "Mailbox does not exist");
            return true;
        }
    );

    // Case C: Transport does not implement supported interface
    const invalidTransport = { someUnsupportedMethod: () => { } };
    const serviceC = createEmailDeliveryService({ transport: invalidTransport, logger });

    await assert.rejects(
        () => serviceC.sendStudentVerificationEmail({
            to: "student@astu.edu.et",
            studentName: "Abebe",
            verificationCode: generateVerificationCode(),
            expiresAt: validFutureDate()
        }),
        /Transport does not implement a supported dispatch interface/
    );
});

// ============================================================================
// 8. Secret leak prevention in logs
// ============================================================================
test("sensitive verification codes and raw message bodies are never logged", async () => {
    const logger = createMockLogger();
    const code = generateVerificationCode();
    const recipient = "real.student.name@astu.edu.et";

    // 1. Success run
    const successTransport = async () => ({ delivered: true, messageId: "msg-safe-01" });
    const service = createEmailDeliveryService({ transport: successTransport, logger });

    await service.sendStudentVerificationEmail({
        to: recipient,
        studentName: "Secret Student",
        studentNumber: "ID-9999",
        verificationCode: code,
        expiresAt: validFutureDate()
    });

    // 2. Failure run
    const failTransport = async () => {
        throw new Error("SMTP authentication credentials rejected");
    };
    const failService = createEmailDeliveryService({ transport: failTransport, logger });

    await assert.rejects(
        () => failService.sendStudentVerificationEmail({
            to: recipient,
            studentName: "Secret Student",
            verificationCode: code,
            expiresAt: validFutureDate()
        }),
        EmailDeliveryError
    );

    // 3. Verify logged contents
    assert.ok(logger.logs.length >= 2, "Logger captured entries");
    for (const logEntry of logger.logs) {
        // Assert the verification code is NOT present in stringified logs
        assert.equal(
            logEntry.stringified.includes(code),
            false,
            `Log entry (${logEntry.level}) must not contain verification code`
        );
        // Assert the full unmasked email is NOT present
        assert.equal(
            logEntry.stringified.includes("real.student.name@astu.edu.et"),
            false,
            "Log entry must not contain unmasked recipient email"
        );
        // Assert email body content is NOT present
        assert.equal(
            logEntry.stringified.includes("ASTU Student Management System"),
            false,
            "Log entry must not contain email body content"
        );
        // Verify masked email pattern is used
        assert.ok(
            logEntry.stringified.includes("r***e@astu.edu.et"),
            "Log entry should contain masked recipient email"
        );
    }
});

// ============================================================================
// 9. Database-free assertion
// ============================================================================
test("email delivery service tests remain strictly database-free", () => {
    assert.equal(mongoose.connection.readyState, 0);
});

