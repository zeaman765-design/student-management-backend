
const mongoose = require("mongoose");

const sectionSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: [true, "Section name is required"],
            trim: true
        },
        class: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Class",
            required: [true, "Class is required"]
        },
        capacity: {
            type: Number,
            min: [1, "Section capacity must be at least 1"],
            default: 40
        },
        createdBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true
        }
    },
    {
        timestamps: true,
        // Required indexes are checked read-only by startup readiness.
        autoIndex: false
    }
);

sectionSchema.index(
    { name: 1, class: 1 },
    { unique: true }
);

module.exports = mongoose.model("Section", sectionSchema);
