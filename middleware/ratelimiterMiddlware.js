const rateLimit = require("express-rate-limit");

const authlimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: {
        message: "Too many attempts. Please try again later."
    }
});

module.exports = authlimiter;