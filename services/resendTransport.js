"use strict";

const { Resend } = require("resend");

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
 * Creates an email transport that delivers verification emails via the Resend API.
 *
 * @param {Object} options
 * @param {string} [options.apiKey] - Resend API key (e.g. process.env.RESEND_API_KEY)
 * @param {string} [options.fromEmail] - Sender address (e.g. process.env.RESEND_FROM_EMAIL)
 * @param {Object} [options.client] - Pre-configured Resend client (e.g. for testing / mocking)
 * @param {Object} [options.logger] - Logger instance (defaults to console)
 * @returns {Object|null} Transport instance or null if unconfigured
 */
const createResendTransport = ({
    apiKey,
    fromEmail,
    client = null,
    logger = console
} = {}) => {
    let resendClient = client;
    if (!resendClient) {
        if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
            return null;
        }
        resendClient = new Resend(apiKey.trim());
    }

    if (!fromEmail || typeof fromEmail !== "string" || !fromEmail.trim()) {
        return null;
    }

    const normalizedFrom = fromEmail.trim();

    /**
     * Dispatches verification email via Resend.
     * Complies with the transport contract expected by createEmailDeliveryService.
     */
    const sendVerificationEmail = async ({
        to,
        subject,
        text,
        html
    }) => {
        if (!to || typeof to !== "string") {
            throw new TypeError("Recipient email is required for dispatch");
        }

        const normalizedTo = to.trim().toLowerCase();

        try {
            const { data, error } = await resendClient.emails.send({
                from: normalizedFrom,
                to: [normalizedTo],
                subject,
                text,
                html
            });

            if (error) {
                const statusCode = typeof error.statusCode === "number" ? error.statusCode : 502;
                const errorName = typeof error.name === "string" ? error.name : "ProviderRejection";
                const safeMessage = typeof error.message === "string" && error.message.trim()
                    ? error.message.trim()
                    : "Email delivery was rejected by email provider";

                try {
                    logger.error("[resend] dispatch rejected by provider", {
                        category: errorName,
                        statusCode,
                        recipient: maskEmail(normalizedTo)
                    });
                } catch (_) { /* logging failure must not mask error */ }

                return {
                    delivered: false,
                    error: safeMessage
                };
            }

            if (!data || typeof data.id !== "string" || !data.id.trim()) {
                try {
                    logger.error("[resend] provider returned success without message ID", {
                        recipient: maskEmail(normalizedTo)
                    });
                } catch (_) { /* logging failure must not mask error */ }

                return {
                    delivered: false,
                    error: "Email provider response did not contain a dispatch identifier"
                };
            }

            const messageId = data.id.trim();

            try {
                logger.info("[resend] verification email dispatched successfully", {
                    recipient: maskEmail(normalizedTo),
                    messageId
                });
            } catch (_) { /* logging failure must not mask success */ }

            return {
                delivered: true,
                messageId
            };
        } catch (networkError) {
            try {
                logger.error("[resend] network or transport exception during dispatch", {
                    category: networkError?.name || "NetworkError",
                    recipient: maskEmail(normalizedTo)
                });
            } catch (_) { /* logging failure must not mask error */ }

            throw networkError;
        }
    };

    return {
        sendVerificationEmail,
        isAvailable: () => true
    };
};

module.exports = {
    createResendTransport,
    maskEmail
};

