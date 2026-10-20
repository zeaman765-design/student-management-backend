const mongoose = require('mongoose');
const dotenv = require('dotenv');
const { validateMongoUri } = require('./runtimeConfig');
dotenv.config();

const createConnectDB = ({
    mongooseClient = mongoose,
    uri = () => process.env.MONGODB_URI,
    onConnected = () => console.log('MongoDB connected successfully')
} = {}) => async () => {
    const connectionUri = typeof uri === "function" ? uri() : uri;
    try {
        validateMongoUri(connectionUri);
    } catch (_) {
        const error = new Error("MONGODB_URI is not configured or invalid");
        error.name = "MongoConnectionError";
        throw error;
    }

    try {
        await mongooseClient.connect(connectionUri, { autoIndex: false });
    } catch (cause) {
        const error = new Error("MongoDB connection failed");
        error.name = "MongoConnectionError";
        error.cause = cause;
        throw error;
    }
    onConnected();
};

const connectDB = createConnectDB();

module.exports = connectDB;
module.exports.createConnectDB = createConnectDB;
