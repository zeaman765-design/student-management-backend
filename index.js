const express = require('express');
const cors = require('cors');
const app = express();
app.use(cors());
const port = 3000;  
const dotenv = require('dotenv');

dotenv.config();

const connectDB = require('./config/db');
const studentRoutes = require('./routes/studentRoute');
const authRoutes = require('./routes/authRoute');
const userRoutes = require('./routes/userRoute');
const errorHandler = require('./middleware/errorMiddleware');


connectDB(); // Connect to MongoDB

app.get("/", (req, res) => {
    res.json({
        message: "Backend is running"
    });
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use("/uploads", express.static("uploads"));
app.use('/api/users', userRoutes);

app.use('/api/auth', authRoutes);

app.use('/api/students', studentRoutes);

app.use(errorHandler);

app.listen(port, () => {
    console.log(`Server is running on http://localhost:${port}`);
});