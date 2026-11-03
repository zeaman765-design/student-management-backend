"use strict";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_LENGTH = 254;
const CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

class EmailDeliveryError extends Error {
    constructor(message, options = {}) {
        super(message);
        this.name = "EmailDeliveryError";
        this.statusCode = options.statusCode || 503;
        this.category = options.category || "DeliveryFailure";
        if (options.cause) this.cause = options.cause;
    }
}

class EmailTransportUnavailableError extends EmailDeliveryError {
    constructor(message = "Email delivery transport is not configured") {
        super(message, { category: "TransportUnavailable", statusCode: 503 });
        this.name = "EmailTransportUnavailableError";
    }
}

/**
 * Mask an email address for safe observability without exposing PII.
 * Example: "student.name@astu.edu.et" -> "s***e@astu.edu.et"
 */
const maskEmail = (email) => {
    if (typeof email !== "string") return "unknown";
    const parts = email.trim().toLowerCase().split("@");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return "unknown";
    const [local, domain] = parts;
    const maskedLocal = local.length <= 2
        ? `${local[0] || ""}*`
        : `${local[0]}***${local[local.length - 1]}`;
    return `${maskedLocal}@${domain}`;
};

/**
 * Validate required email dispatch parameters.
 */
const validateDispatchParams = ({ to, studentName, studentNumber, verificationCode, expiresAt }) => {
    if (typeof to !== "string" || !to.trim() || to.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(to.trim())) {
        throw new TypeError("Recipient email address is invalid or missing");
    }
    if (typeof studentName !== "string" || !studentName.trim()) {
        throw new TypeError("Student name is required");
    }
    if (studentNumber !== undefined && studentNumber !== null && typeof studentNumber !== "string") {
        throw new TypeError("Student number must be a string if provided");
    }
    if (typeof verificationCode !== "string" || !CODE_PATTERN.test(verificationCode)) {
        throw new TypeError("Verification code format is invalid");
    }
    if (!(expiresAt instanceof Date) || Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
        throw new TypeError("Expiration timestamp must be a valid future Date");
    }
};

/**
 * Format the standard verification email content.
 */
const formatVerificationContent = ({ studentName, studentNumber, verificationCode, expiresAt }) => {
    const studentIdentifier = studentNumber ? ` (${studentNumber.trim()})` : "";
    const expiryUtc = expiresAt.toUTCString();

    const subject = "ASTU Student Identity Verification Code";

    const text = [
        `Dear ${studentName.trim()}${studentIdentifier},`,
        "",
        "An identity verification challenge was issued for your student record in the ASTU Student Management System.",
        "",
        "Your verification code is:",
        verificationCode,
        "",
        `This code is valid for 15 minutes and will expire at ${expiryUtc}.`,
        "",
        "Security Notice:",
        "- Enter this code in the ASTU student verification portal to link your academic record.",
        "- Never share this code with anyone. ASTU staff will never ask for your code.",
        "- If you did not expect this code, please report this to the registrar immediately.",
        "",
        "Regards,",
        "Adama Science and Technology University"
    ].join("\n");

    const html = [
        `<!DOCTYPE html>`,
        `<html><body>`,
        `<h2>ASTU Student Identity Verification</h2>`,
        `<p>Dear <strong>${studentName.trim()}${studentIdentifier}</strong>,</p>`,
        `<p>An identity verification challenge was issued for your student record in the ASTU Student Management System.</p>`,
        `<p>Your verification code is:</p>`,
        `<p style="font-size: 20px; font-weight: bold; font-family: monospace; letter-spacing: 2px; padding: 10px; background-color: #f0f4f8; display: inline-block;">${verificationCode}</p>`,
        `<p>This code will expire in 15 minutes at <strong>${expiryUtc}</strong>.</p>`,
        `<p><em>Security Notice:</em> Never share this code with anyone. If you did not expect this verification code, please contact the registrar immediately.</p>`,
        `<p>Regards,<br>Adama Science and Technology University</p>`,
        `</body></html>`
    ].join("");

    return { subject, text, html };
};

const { createResendTransport } = require("./resendTransport");

const resolveDefaultTransport = (environment = process.env, logger = console) => {
    const apiKey = environment.RESEND_API_KEY;
    const fromEmail = environment.RESEND_FROM_EMAIL;
    if (apiKey && typeof apiKey === "string" && apiKey.trim() &&
        fromEmail && typeof fromEmail === "string" && fromEmail.trim()) {
        return createResendTransport({ apiKey: apiKey.trim(), fromEmail: fromEmail.trim(), logger });
    }
    return null;
};

/**
 * Factory function creating an email delivery service instance.
 *
 * Keeps provider transport decoupled from verification workflow.
 * When transport is omitted, resolves from environment or fails closed with EmailTransportUnavailableError.
 */
const createEmailDeliveryService = ({
    transport = null,
    logger = console,
    environment = process.env
} = {}) => {
    const getActiveTransport = () => {
        if (transport) return transport;
        return resolveDefaultTransport(environment, logger);
    };

    const isTransportAvailable = () => Boolean(getActiveTransport());

    const sendStudentVerificationEmail = async ({
        to,
        studentName,
        studentNumber,
        verificationCode,
        expiresAt
    }) => {
        validateDispatchParams({ to, studentName, studentNumber, verificationCode, expiresAt });

        const activeTransport = getActiveTransport();
        if (!activeTransport) {
            try {
                logger.error("[email] verification dispatch refused: transport unavailable", {
                    category: "TransportUnavailable",
                    recipient: maskEmail(to)
                });
            } catch (_) { /* logging failure must not mask primary error */ }
            throw new EmailTransportUnavailableError();
        }

        const normalizedTo = to.trim().toLowerCase();
        const content = formatVerificationContent({
            studentName,
            studentNumber,
            verificationCode,
            expiresAt
        });

        try {
            let result;
            if (typeof activeTransport.sendVerificationEmail === "function") {
                result = await activeTransport.sendVerificationEmail({
                    to: normalizedTo,
                    studentName: studentName.trim(),
                    studentNumber: studentNumber ? studentNumber.trim() : undefined,
                    verificationCode,
                    expiresAt,
                    subject: content.subject,
                    text: content.text,
                    html: content.html
                });
            } else if (typeof activeTransport.sendMail === "function") {
                result = await activeTransport.sendMail({
                    to: normalizedTo,
                    subject: content.subject,
                    text: content.text,
                    html: content.html
                });
            } else if (typeof activeTransport === "function") {
                result = await activeTransport({
                    to: normalizedTo,
                    studentName: studentName.trim(),
                    studentNumber: studentNumber ? studentNumber.trim() : undefined,
                    verificationCode,
                    expiresAt,
                    subject: content.subject,
                    text: content.text,
                    html: content.html
                });
            } else {
                throw new EmailDeliveryError("Transport does not implement a supported dispatch interface");
            }

            if (!result || result.delivered === false) {
                const message = typeof result?.error === "string" ? result.error : "Email delivery was rejected by transport";
                throw new EmailDeliveryError(message);
            }

            const messageId = typeof result.messageId === "string" && result.messageId.trim()
                ? result.messageId.trim()
                : undefined;

            try {
                logger.info("[email] verification dispatch successful", {
                    recipient: maskEmail(normalizedTo),
                    messageId: messageId || "unavailable"
                });
            } catch (_) { /* logging failure must not mask success */ }

            return {
                delivered: true,
                messageId
            };
        } catch (error) {
            if (error instanceof EmailDeliveryError) {
                try {
                    logger.error("[email] verification dispatch failed", {
                        category: error.category || "DeliveryFailure",
                        recipient: maskEmail(normalizedTo)
                    });
                } catch (_) { /* logging failure must not mask error */ }
                throw error;
            }

            try {
                logger.error("[email] verification dispatch transport error", {
                    category: error?.name || "TransportError",
                    recipient: maskEmail(normalizedTo)
                });
            } catch (_) { /* logging failure must not mask error */ }

            throw new EmailDeliveryError("Failed to deliver verification email through configured transport", {
                cause: error,
                category: "TransportFailure"
            });
        }
    };

    return {
        isTransportAvailable,
        sendStudentVerificationEmail
    };
};

// Default unconfigured singleton that fails closed unless transport is injected.
const defaultService = createEmailDeliveryService();

module.exports = {
    createEmailDeliveryService,
    sendStudentVerificationEmail: defaultService.sendStudentVerificationEmail,
    isTransportAvailable: defaultService.isTransportAvailable,
    resolveDefaultTransport,
    EmailDeliveryError,
    EmailTransportUnavailableError,
    maskEmail
};

