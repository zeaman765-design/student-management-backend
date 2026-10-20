const mongoose = require("mongoose");

const userSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: true,
            trim: true
        },

        email: {
            type: String,
            required: true,
            unique: true,
            lowercase: true,
            trim: true
        },

        password: {
            type: String,
            required: true
        },
        role: {
            type: String,
            enum: ["user", "admin"],
            default: "user"
        },
        // Optional security metadata. Legacy role remains for API compatibility
        // and is not a source of new permission grants.
        disabledAt: {
            type: Date,
            default: undefined
        },
        authorizationVersion: {
            type: Number,
            min: 0,
            default: undefined
        }
    },
    {
        timestamps: true,
        // Indexes are verified explicitly before the HTTP listener starts.
        autoIndex: false
    }
);

const User = mongoose.model("User", userSchema);

module.exports = User;
