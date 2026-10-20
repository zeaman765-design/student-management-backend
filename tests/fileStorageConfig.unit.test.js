const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { getFileStorageConfig } = require("../services/fileStorageConfig");

test("storage configuration derives private directories from an explicit absolute root without creating them", () => {
    const testParent = fs.mkdtempSync(path.join(os.tmpdir(), "astu-file-storage-"));
    const root = path.join(testParent, "storage-root");
    try {
        const config = getFileStorageConfig(root);
        assert.deepEqual(config, {
            root,
            stagingDirectory: path.join(root, "staging"),
            publishedDirectory: path.join(root, "published")
        });
        assert.equal(Object.isFrozen(config), true);
        assert.equal(fs.existsSync(root), false);
        assert.equal(fs.existsSync(config.stagingDirectory), false);
        assert.equal(fs.existsSync(config.publishedDirectory), false);
    } finally {
        fs.rmSync(testParent, { recursive: true, force: true });
    }
});

test("storage configuration rejects missing, relative, and unsafe roots", () => {
    assert.throws(() => getFileStorageConfig(""), /explicitly configured/);
    assert.throws(() => getFileStorageConfig("relative/storage"), /absolute path/);
    assert.throws(() => getFileStorageConfig(path.parse(process.cwd()).root), /filesystem root/);
    assert.throws(() => getFileStorageConfig(process.cwd()), /separate from the application/);
    assert.throws(() => getFileStorageConfig(path.dirname(process.cwd())), /separate from the application/);
    assert.throws(() => getFileStorageConfig(`${path.parse(process.cwd()).root}bad\0path`), /safe absolute path/);
});
