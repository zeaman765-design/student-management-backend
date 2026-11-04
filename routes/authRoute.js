const express = require("express");

const protect = require("../middleware/authMiddleware");

const authlimiter = require("../middleware/ratelimiterMiddlware");

const {
    register,
    login,
    logout
} = require("../controllers/authControllers");

const { getMyPermissions } = require("../controllers/permissionController");
const { resolvePublicRegistration } = require("../config/runtimeConfig");

const router = express.Router();

router.get("/register", (req, res) => {
    let enabled = false;
    try {
        enabled = resolvePublicRegistration() === true;
    } catch (_) {
        enabled = false;
    }
    return res.status(enabled ? 200 : 403).json({
        enabled,
        message: enabled
            ? "Public registration is open"
            : "Account creation is unavailable. Please contact your ASTU administrator."
    });
});

router.post("/register", authlimiter, register);

router.post("/login", authlimiter, login);

router.get(
    "/permissions",
    (req, res, next) => {
        res.set("Cache-Control", "no-store");
        next();
    },
    protect,
    getMyPermissions
);

router.post("/logout", protect, logout);

module.exports = router;
