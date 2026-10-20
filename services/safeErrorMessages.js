const getValidationErrorMessage = (error, environment = process.env) => {
    if (environment.NODE_ENV === "production") return "Invalid request data";
    const firstError = error?.errors && Object.values(error.errors)[0];
    return typeof firstError?.message === "string" ? firstError.message : "Invalid request data";
};

module.exports = { getValidationErrorMessage };
