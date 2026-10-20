const crypto = require("node:crypto");
const fs = require("node:fs/promises");

const allowedTypes = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "application/pdf"
]);

class UploadValidationError extends Error {
    constructor() {
        super("Uploaded content could not be verified");
        this.name = "UploadValidationError";
        this.statusCode = 415;
    }
}

const detectContentType = (buffer) => {
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
        return "image/jpeg";
    }
    if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
        return "image/png";
    }
    if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" &&
        buffer.toString("ascii", 8, 12) === "WEBP") {
        return "image/webp";
    }
    const pdfHeader = buffer.subarray(0, Math.min(buffer.length, 1024)).toString("latin1");
    if (/%PDF-[0-9]\.[0-9]/.test(pdfHeader)) return "application/pdf";
    return undefined;
};

const inspectStagedFile = async (filePath, declaredType) => {
    const bytes = await fs.readFile(filePath);
    const contentType = detectContentType(bytes);
    if (!contentType || !allowedTypes.has(contentType) || contentType !== declaredType || bytes.length === 0 || bytes.length > 5 * 1024 * 1024) {
        throw new UploadValidationError();
    }
    return {
        contentType,
        size: bytes.length,
        checksum: crypto.createHash("sha256").update(bytes).digest("hex")
    };
};

const sanitizeDisplayFilename = (input) => {
    const lastSegment = String(input || "").split(/[\\/]/).pop() || "";
    const sanitized = lastSegment
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .replace(/[<>:"|?*]/g, "_")
        .trim()
        .slice(0, 255)
        .trim();
    return sanitized && sanitized !== "." && sanitized !== ".." ? sanitized : "upload";
};

module.exports = { UploadValidationError, detectContentType, inspectStagedFile, sanitizeDisplayFilename };
