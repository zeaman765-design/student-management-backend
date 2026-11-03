// Manually invoked operation to initialize the 16 verified application collections.
// Usage:
// node .\scripts\initializeApplicationCollections.js --database express_pilot --confirm-database express_pilot --cluster-host "<approved-host>" --confirm-cluster-host "<approved-host>"

"use strict";

const mongoose = require("mongoose");
const {
    validateApplicationDatabaseTarget
} = require("../config/applicationDatabaseTarget");

const APPLICATION_COLLECTIONS = Object.freeze([
    "academicyears",
    "auditlogs",
    "classes",
    "departments",
    "files",
    "lecturerinvitations",
    "organizationalunits",
    "permissions",
    "programs",
    "rolepermissions",
    "roles",
    "sections",
    "students",
    "studentverifications",
    "userroles",
    "users"
]);

const SIMPLE_COLLATION = Object.freeze({ locale: "simple" });

class CollectionInitializationError extends Error {
    constructor(message) {
        super(message);
        this.name = "CollectionInitializationError";
    }
}

const fail = (message) => { throw new CollectionInitializationError(message); };

const isSimpleCollation = (collation) =>
    collation === undefined ||
    (collation &&
        typeof collation === "object" &&
        !Array.isArray(collation) &&
        Object.keys(collation).length === 1 &&
        collation.locale === "simple");

const validateTarget = (args, configuredUri = process.env.MONGODB_URI) => {
    try {
        return validateApplicationDatabaseTarget(args, configuredUri);
    } catch (err) {
        fail(err.message || "Target validation failed.");
    }
};

const runCollectionInitialization = async (connection, { collections = APPLICATION_COLLECTIONS } = {}) => {
    if (!connection || !connection.db || typeof connection.db.listCollections !== "function") {
        fail("A connected MongoDB database is required for collection initialization.");
    }

    let existingCursor;
    let existingList;
    try {
        existingCursor = connection.db.listCollections({}, { nameOnly: false });
        existingList = await existingCursor.toArray();
    } catch (_) {
        fail("Existing database collections could not be inspected.");
    }

    const existingMap = new Map(existingList.map((col) => [col.name, col]));

    // Check collation on any existing collections that match our approved list
    for (const name of collections) {
        if (existingMap.has(name)) {
            const collation = existingMap.get(name).options?.collation;
            if (!isSimpleCollation(collation)) {
                fail(`Collection ${name} has an unsupported default collation.`);
            }
        }
    }

    const created = [];
    for (const name of collections) {
        if (!existingMap.has(name)) {
            try {
                await connection.db.createCollection(name, { collation: SIMPLE_COLLATION });
                created.push(name);
            } catch (_) {
                fail(`Failed to create collection ${name}.`);
            }
        }
    }

    // Post-creation verification
    let verifiedList;
    try {
        verifiedList = await connection.db.listCollections({}, { nameOnly: false }).toArray();
    } catch (_) {
        fail("Verified collections could not be inspected.");
    }

    const verifiedMap = new Map(verifiedList.map((col) => [col.name, col]));
    for (const name of collections) {
        if (!verifiedMap.has(name)) {
            fail(`Required collection ${name} is missing after initialization.`);
        }
    }

    return {
        totalApproved: collections.length,
        alreadyExisted: collections.length - created.length,
        created
    };
};

const main = async (args = process.argv.slice(2)) => {
    const validatedTarget = validateTarget(args, process.env.MONGODB_URI);

    require("../config/db");
    const connection = mongoose.createConnection();
    let result;
    let failed = false;

    try {
        await connection.openUri(validatedTarget.uri, {
            autoIndex: false,
            autoCreate: false
        });

        if (connection.name !== validatedTarget.databaseName ||
            connection.db?.databaseName !== validatedTarget.databaseName) {
            fail("The connected database does not match the confirmed application database.");
        }

        result = await runCollectionInitialization(connection);
    } catch (error) {
        failed = true;
        console.error(error instanceof CollectionInitializationError
            ? error.message
            : "Collection initialization failed safely; diagnostic details were withheld.");
        process.exitCode = 1;
    } finally {
        try {
            await connection.close();
        } catch (_) {
            if (!failed) {
                console.error("Connection cleanup failed after collection initialization.");
                process.exitCode = 1;
            }
        }
    }

    if (!failed && result) {
        console.log(`Application collections verified (${result.totalApproved} total: ${result.alreadyExisted} existed, ${result.created.length} created).`);
    }
};

if (require.main === module) {
    main().catch(() => {
        console.error("Collection initialization failed safely.");
        process.exitCode = 1;
    });
}

module.exports = {
    APPLICATION_COLLECTIONS,
    CollectionInitializationError,
    validateTarget,
    runCollectionInitialization,
    main
};

