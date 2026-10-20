const path = require("node:path");

function isSameOrInside(parentPath, candidatePath) {
    const relativePath = path.relative(parentPath, candidatePath);
    return relativePath === "" || (
        relativePath !== ".." &&
        !relativePath.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relativePath)
    );
}

function getFileStorageConfig(storageRoot = process.env.ASTU_FILE_STORAGE_ROOT) {
    if (typeof storageRoot !== "string" || storageRoot.length === 0 || storageRoot.trim() !== storageRoot) {
        throw new Error("ASTU_FILE_STORAGE_ROOT must be explicitly configured as an absolute path");
    }
    if (storageRoot.includes("\0") || !path.isAbsolute(storageRoot)) {
        throw new Error("ASTU_FILE_STORAGE_ROOT must be a safe absolute path");
    }

    const root = path.resolve(storageRoot);
    const filesystemRoot = path.parse(root).root;
    if (root === filesystemRoot) {
        throw new Error("ASTU_FILE_STORAGE_ROOT cannot be a filesystem root");
    }

    const applicationRoot = path.resolve(process.cwd());
    if (isSameOrInside(applicationRoot, root) || isSameOrInside(root, applicationRoot)) {
        throw new Error("ASTU_FILE_STORAGE_ROOT must be separate from the application directory");
    }

    return Object.freeze({
        root,
        stagingDirectory: path.join(root, "staging"),
        publishedDirectory: path.join(root, "published")
    });
}

module.exports = { getFileStorageConfig };
