const mongoose = require("mongoose");

const studentSchema = new mongoose.Schema({
    name: {
        type: String,
        required: [true, "Name is required"],
        trim: true
    },

    age: {
        type: Number,
        required: [true, "Age is required"],
        min: [15, "Age must be between 15 and 100"],
max: [100, "Age must be between 15 and 100"]
    },

    department: {
        type: String,
        required: [true, "Department is required"],
        trim: true
    },

    year: {
        type: Number,
        required: [true, "Year is required"],
        min: [1, "Year must be at least 1"],
        max: [6, "Year cannot be greater than 6"]
    },
        class: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Class",
        default: null
    },

    section: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Section",
        default: null
    },
    // Optional identity-linking fields. Stage 1 never links legacy records.
    studentNumber: {
        type: String,
        default: undefined
    },
    linkedUser: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: undefined
    },
    identityVerifiedAt: {
        type: Date,
        default: undefined
    },
    identityVerifiedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: undefined
    }
}, { autoIndex: false });

// studentNumber intentionally has no unique index until its canonical form
// and all legacy values have been reviewed. This index only constrains future
// explicit account links; it is not built automatically.
studentSchema.index(
    { linkedUser: 1 },
    {
        unique: true,
        partialFilterExpression: { linkedUser: { $type: "objectId" } },
        name: "student_linked_user_unique"
    }
);

const studentModel = mongoose.model("Student", studentSchema);

module.exports = studentModel;
