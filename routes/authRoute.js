const express = require("express");

const protect = require("../middleware/authMiddleware");

const authlimiter = require("../middleware/rateLimiterMiddlware");

const {
    register,
    login
} = require("../controllers/authControllers");

const router = express.Router();

router.post("/register", authlimiter, register);

router.post("/login", authlimiter, login);

router.post("/logout", protect, (req, res) => {
    res.json({
        message: "Logout successful"
    });
});

module.exports = router;