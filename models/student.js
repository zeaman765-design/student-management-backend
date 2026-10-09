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
    }
});

const studentModel = mongoose.model("Student", studentSchema);

module.exports = studentModel;