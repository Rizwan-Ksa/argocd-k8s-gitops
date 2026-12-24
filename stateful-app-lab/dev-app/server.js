const express = require("express");
const { Pool } = require("pg");

const app = express();
app.use(express.json());

const pool = new Pool({
  host: process.env.DB_HOST || "postgres",
  port: 5432,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
});

app.get("/healthz", (req, res) => {
  res.json({ status: "alive" });
});

app.get("/readyz", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ready", database: "connected" });
  } catch (error) {
    res.status(503).json({ status: "not ready" });
  }
});

app.get("/api/notes", async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM notes ORDER BY id"
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: "Database query failed" });
  }
});

app.post("/api/notes", async (req, res) => {
  try {
    const { message } = req.body;

    const result = await pool.query(
      "INSERT INTO notes (message) VALUES ($1) RETURNING *",
      [message]
    );

    res.status(201).json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: "Could not create note" });
  }
});

const port = 3000;

app.listen(port, "0.0.0.0", () => {
  console.log(`dev-app listening on port ${port}`);
});