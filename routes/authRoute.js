const express = require("express");

const protect = require("../middleware/authMiddleware");

const authlimiter = require("../middleware/ratelimiterMiddlware");

const {
    register,
    login,
    logout
} = require("../controllers/authControllers");

const { getMyPermissions } = require("../controllers/permissionController");

const router = express.Router();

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