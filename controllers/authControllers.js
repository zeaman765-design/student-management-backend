const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");

const User = require("../models/User");


// REGISTER
const register = async (req, res) => {
    try {
      const name = req.body.name?.trim();
      const password = req.body.password;
      const email = req.body.email?.trim().toLowerCase();
        if (!name || !email || !password) {
            return res.status(400).json({
                message: "Name, email, and password are required"
            });
        }

        if (password.length < 8) {
    return res.status(400).json({
        message: "Password must be at least 8 characters"
    });
}

const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

if (!emailRegex.test(email)) {
    return res.status(400).json({
        message: "Please provide a valid email"
    });
}

if (name.trim().length < 2) {
    return res.status(400).json({
        message: "Name must be at least 2 characters"
    });
}

        const existingUser = await User.findOne({ email });

        if (existingUser) {
            return res.status(400).json({
                message: "User already exists"
            });
        }

        const hashedPassword = await bcrypt.hash(password, 10);

        const newUser = await User.create({
            name,
            email,
            password: hashedPassword
        });

        res.status(201).json({
            message: "User registered successfully",
            user: {
                id: newUser._id,
                name: newUser.name,
                email: newUser.email,
                role: newUser.role || "user"
            }
        });

    } catch (error) {
    if (error.code === 11000) {
        return res.status(400).json({
            message: "Email already exists"
        });
    }

    res.status(500).json({
        message: "Error registering user"
    });
}
};


// LOGIN
const login = async (req, res) => {
    try {
        const email = req.body.email?.trim().toLowerCase();
        const password = req.body.password;

        if (!email || !password) {
            return res.status(400).json({
                message: "Email and password are required"
            });
        }
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

if (!emailRegex.test(email)) {
    return res.status(400).json({
        message: "Please provide a valid email"
    });
}

        const user = await User.findOne({ email });

        if (!user) {
            return res.status(401).json({
                message: "Invalid email or password"
            });
        }

        const isMatch = await bcrypt.compare(
            password,
            user.password
        );

        if (!isMatch) {
            return res.status(401).json({
                message: "Invalid email or password"
            });
        }

        const token = jwt.sign(
            {
                userId: user._id,
                email: user.email,
                role: user.role || "user"
            },
            process.env.JWT_SECRET,
            {
                expiresIn: "1h"
            }
        );

       res.json({
    message: "Login successful",
    token,
    user: {
        id: user._id,
        name: user.name,
        email: user.email,
        role: user.role || "user"
    }
});

    } catch (error) {
        res.status(500).json({
            message: "Error logging in"
        });
    }
};


module.exports = {
    register,
    login
};