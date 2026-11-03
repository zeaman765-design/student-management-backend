const rateLimit = require("express-rate-limit");

const authlimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: {
        message: "Too many attempts. Please try again later."
    },
    standardHeaders: true,
    legacyHeaders: false
});

const verificationChallengeLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: {
        message: "Too many verification challenge requests. Please try again later."
    },
    standardHeaders: true,
    legacyHeaders: false
});

const verificationVerifyLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 15,
    message: {
        message: "Too many verification attempts. Please try again later."
    },
    standardHeaders: true,
    legacyHeaders: false
});

const fileUploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: {
        message: "Too many upload requests. Please try again later."
    },
    standardHeaders: true,
    legacyHeaders: false
});

authlimiter.authlimiter = authlimiter;
authlimiter.verificationChallengeLimiter = verificationChallengeLimiter;
authlimiter.verificationVerifyLimiter = verificationVerifyLimiter;
authlimiter.fileUploadLimiter = fileUploadLimiter;

module.exports = authlimiter;
