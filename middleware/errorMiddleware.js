const errorHandler = (err, req, res, next) => {

    console.error(err.stack);

    if (err.name === "CastError") {
        return res.status(400).json({
            message: "Invalid ID"
        });
    }

    res.status(err.statusCode || 500).json({
        message: err.message || "Something went wrong"
    });

};

module.exports = errorHandler;