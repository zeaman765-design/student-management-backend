const crypto = require("node:crypto");
const mongoose = require("mongoose");

const allowedContentTypes = [
    "image/jpeg",
    "image/png",
    "image/webp",
    "application/pdf"
];
const lifecycleStates = ["staged", "publishing", "published", "deleting"];
const publicationAttemptIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const fileSchema = new mongoose.Schema({
    owner: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true
    },
    storageKey: {
        type: String,
        required: true,
        immutable: true,
        default: () => crypto.randomBytes(32).toString("hex"),
        match: /^[a-f0-9]{64}$/
    },
    displayFilename: {
        type: String,
        required: true,
        trim: true,
        maxlength: 255,
        validate: {
            validator: (value) => typeof value === "string" &&
                value.length > 0 &&
                !/[\\/<>:"|?*\u0000-\u001f\u007f]/.test(value) &&
                value !== "." && value !== "..",
            message: "displayFilename must be a sanitized filename"
        }
    },
    contentType: {
        type: String,
        required: true,
        enum: allowedContentTypes
    },
    size: {
        type: Number,
        required: true,
        min: 1,
        max: 5 * 1024 * 1024,
        validate: {
            validator: Number.isSafeInteger,
            message: "size must be a safe integer"
        }
    },
    checksum: {
        type: String,
        required: true,
        lowercase: true,
        match: /^[a-f0-9]{64}$/
    },
    status: {
        type: String,
        required: true,
        enum: lifecycleStates,
        default: "staged"
    },
    // This is a non-secret correlation identifier, not a credential. The
    // status compare-and-set is what prevents multiple publishers claiming a file.
    publicationAttemptId: {
        type: String,
        default: undefined,
        match: publicationAttemptIdPattern
    },
    publicationStartedAt: {
        type: Date,
        default: undefined
    }
}, {
    timestamps: true,
    strict: "throw",
    autoIndex: false
});

fileSchema.pre("validate", function validatePublicationState() {
    const isPublishing = this.status === "publishing";
    const validAttemptId = typeof this.publicationAttemptId === "string" &&
        publicationAttemptIdPattern.test(this.publicationAttemptId);
    const validStartedAt = this.publicationStartedAt instanceof Date &&
        !Number.isNaN(this.publicationStartedAt.getTime());

    if (isPublishing && !validAttemptId) {
        this.invalidate("publicationAttemptId", "A publishing File requires a valid publication attempt ID");
    }
    if (isPublishing && !validStartedAt) {
        this.invalidate("publicationStartedAt", "A publishing File requires a publication start time");
    }
    if (!isPublishing && this.publicationAttemptId !== undefined) {
        this.invalidate("publicationAttemptId", "Publication attempt metadata is allowed only while publishing");
    }
    if (!isPublishing && this.publicationStartedAt !== undefined) {
        this.invalidate("publicationStartedAt", "Publication attempt metadata is allowed only while publishing");
    }
});

fileSchema.index({ storageKey: 1 }, { unique: true, name: "file_storage_key_unique" });
fileSchema.index({ owner: 1, createdAt: -1 }, { name: "file_owner_created_lookup" });

module.exports = mongoose.model("File", fileSchema);
