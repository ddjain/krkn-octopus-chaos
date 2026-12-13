"use strict";

const express = require("express");
const {Pool} = require("pg");
const {createHash, randomBytes, randomUUID, timingSafeEqual} = require("node:crypto");
const {readFileSync} = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const indexPath = path.join(__dirname, "index.html");
const html = readFileSync(indexPath, "utf8");
const simulationSource = html.match(/<script id="dive-simulation">([\s\S]*?)<\/script>/)[1];
const dive = vm.runInNewContext(simulationSource + "\nKrknDive");
const {ADMIN_USERNAME, ADMIN_PASSWORD, TRUST_PROXY, APP_ORIGIN} = process.env;
if (!ADMIN_USERNAME || ADMIN_USERNAME.includes(":") || !ADMIN_PASSWORD) {
  throw new Error("Set ADMIN_USERNAME (without a colon) and ADMIN_PASSWORD.");
}
const port = Number(process.env.PORT || 8080);
const pool = new Pool({connectionTimeoutMillis: 5000});
pool.on("error", error => console.error("Database connection error", error.code));
const app = express();
app.disable("x-powered-by");
if (TRUST_PROXY) app.set("trust proxy", TRUST_PROXY);
app.use((req, res, next) => {
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "no-referrer");
  next();
});

const digest = value => createHash("sha256").update(value).digest("hex");
const credentialsDigest = Buffer.from(digest(ADMIN_USERNAME + ":" + ADMIN_PASSWORD), "hex");
const cookieName = "krkn_guest";
const guestLifetime = 365 * 24 * 60 * 60 * 1000;
const idleLimit = 12_000;
const pauseLimit = 600_000;
const clockSlack = 350;
const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const pageSize = 10;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function transaction(work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// Fixed-window limits for the single app process in Compose.
const limits = new Map();
const rejectedRequests = new Map();
function limit(key, maximum, period) {
  const now = Date.now();
  let window = limits.get(key);
  if (!window || now >= window.until) {
    window = {count: 0, until: now + period};
    limits.set(key, window);
  }
  if (++window.count > maximum) throw new ApiError(429, "Too many requests. Try again shortly.");
}

function guestToken(req) {
  const value = req.headers.cookie?.match(/(?:^|;\s*)krkn_guest=([a-f0-9]{64})(?:;|$)/)?.[1];
  return value ? digest(value) : null;
}

async function findGuest(db, req, lock = false) {
  const token = guestToken(req);
  if (!token) return null;
  const result = await db.query(
    "SELECT id FROM guests WHERE token_hash = $1 AND expires_at > now()" + (lock ? " FOR UPDATE" : ""),
    [token]
  );
  return result.rows[0]?.id ?? null;
}

async function requireGuest(db, req) {
  const guest = await findGuest(db, req);
  if (!guest) throw new ApiError(401, "Start a new ranked dive.");
  return guest;
}

async function generation(db, lock = "") {
  const result = await db.query("SELECT generation FROM leaderboard WHERE singleton " + lock);
  return result.rows[0].generation;
}

function exactKeys(body, allowed) {
  if (!body || Array.isArray(body) || typeof body !== "object" ||
      Object.keys(body).some(key => !allowed.includes(key))) {
    throw new ApiError(400, "Invalid request fields.");
  }
}

function validatePlayer(body) {
  exactKeys(body, ["nickname", "email"]);
  const nickname = typeof body.nickname === "string" ? body.nickname.trim().normalize("NFC") : "";
  if (!nickname || [...nickname].length > 24 || /[\p{C}\p{Zl}\p{Zp}]/u.test(nickname)) {
    throw new ApiError(400, "Enter a nickname of 1–24 characters.");
  }
  const email = typeof body.email === "string" ? body.email.trim() : "";
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) || /\p{C}/u.test(email)) {
    throw new ApiError(400, "Enter a valid email address.");
  }
  return {nickname, email};
}

function validateBatch(body) {
  exactKeys(body, ["start", "inputs"]);
  if (!Number.isInteger(body.start) || body.start < 0 || body.start >= dive.maxTicks ||
      !Array.isArray(body.inputs) || body.inputs.length < 1 || body.inputs.length > dive.batchSize ||
      body.start + body.inputs.length > dive.maxTicks ||
      body.inputs.some(input => !Array.isArray(input) || input.length !== 2 ||
        input.some(value => !Number.isInteger(value) || Math.abs(value) > dive.inputScale))) {
    throw new ApiError(400, "Invalid input batch.");
  }
}

function snapshot(run) {
  return {
    status: run.status,
    tick: run.state.tick,
    score: run.state.score,
    lives: run.state.lives
  };
}

function expired(run, now) {
  if (run.status === "paused") return now - Number(run.paused_ms) > pauseLimit;
  return run.status === "active" && now - Number(run.updated_ms) > idleLimit;
}

async function withRun(req, work) {
  if (!uuidPattern.test(req.params.id)) throw new ApiError(404, "Ranked dive unavailable.");
  return transaction(async db => {
    const guest = await requireGuest(db, req);
    if (req.method === "POST") limit("run:" + guest, 420, 60_000);
    const current = await generation(db, "FOR SHARE");
    const result = await db.query(
      "SELECT * FROM runs WHERE id = $1 AND guest_id = $2 AND generation = $3 FOR UPDATE",
      [req.params.id, guest, current]
    );
    const run = result.rows[0];
    if (!run) throw new ApiError(404, "Ranked dive unavailable. Start a new dive.");
    if (run.rules_version !== dive.version || expired(run, Date.now())) {
      throw new ApiError(410, "Ranked dive expired. Start a new dive.");
    }
    return work(db, run, Date.now());
  });
}

function requireAdmin(req, res, next) {
  const encoded = /^Basic ([a-z\d+/]+={0,2})$/i.exec(req.get("Authorization") || "")?.[1];
  const decoded = encoded ? Buffer.from(encoded, "base64") : Buffer.alloc(0);
  const actual = Buffer.from(digest(decoded), "hex");
  if (timingSafeEqual(credentialsDigest, actual)) return next();
  limit("admin-failed:" + req.ip, 12, 60_000);
  res.set("WWW-Authenticate", 'Basic realm="Krkn Admin", charset="UTF-8"');
  throw new ApiError(401, "Admin credentials required.");
}

app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (TRUST_PROXY && !req.secure) throw new ApiError(403, "HTTPS is required.");
  limit("api:" + req.ip, 1800, 60_000);
  next();
});
app.use("/api/admin", requireAdmin);
app.use("/api", (req, res, next) => {
  if (req.method === "POST") {
    const origin = req.get("Origin");
    const allowedOrigin = APP_ORIGIN || req.protocol + "://" + req.get("Host");
    if ((origin && origin !== allowedOrigin) || req.get("Sec-Fetch-Site") === "cross-site") {
      throw new ApiError(403, "Cross-origin requests are blocked.");
    }
    if (!req.is("application/json")) throw new ApiError(415, "Use application/json.");
  }
  next();
});
app.use("/api", express.json({limit: "4kb"}));
app.get("/", (req, res) => res.sendFile(indexPath));
app.get("/api/health", async (req, res) => {
  await pool.query("SELECT 1");
  res.json({ok: true});
});

app.post("/api/runs", async (req, res) => {
  limit("start:" + req.ip, 45, 60_000);
  const {nickname, email} = validatePlayer(req.body);
  const {id, seed, token, best} = await transaction(async db => {
    const current = await generation(db, "FOR SHARE");
    let guest = await findGuest(db, req, true);
    let token;
    if (!guest) {
      guest = randomUUID();
      token = randomBytes(32).toString("hex");
      await db.query("INSERT INTO guests VALUES ($1, $2, $3)", [guest, digest(token), new Date(Date.now() + guestLifetime)]);
    }
    limit("start-guest:" + guest, 15, 60_000);
    // Starting a new dive abandons the guest's previous unfinished dive.
    await db.query("DELETE FROM runs WHERE guest_id = $1 AND status IN ('active', 'paused')", [guest]);
    const id = randomUUID();
    const seed = randomBytes(4).readUInt32LE();
    const state = dive.create(seed);
    state.ranked = true;
    const now = Date.now();
    await db.query(`
      INSERT INTO runs (id, guest_id, generation, nickname, rules_version, state, started_ms, updated_ms)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
    `, [id, guest, current, nickname, dive.version, state, now]);
    await db.query("INSERT INTO prize_contacts VALUES ($1, $2)", [id, email]);
    const record = await db.query(`
      SELECT max(score) AS best FROM runs JOIN prize_contacts ON run_id = runs.id
      WHERE guest_id = $1 AND generation = $2 AND status = 'verified' AND lower(email) = lower($3)
    `, [guest, current, email]);
    return {id, seed, token, best: record.rows[0].best ?? 0};
  });
  if (token) res.cookie(cookieName, token, {httpOnly: true, secure: req.secure, sameSite: "strict", maxAge: guestLifetime});
  res.status(201).json({id, seed, version: dive.version, best});
});

app.post("/api/runs/:id/inputs", async (req, res) => {
  validateBatch(req.body);
  const {start, inputs} = req.body;
  const batchDigest = digest(JSON.stringify(inputs));
  const result = await withRun(req, async (db, run, now) => {
    if (run.last_batch?.start === start && run.last_batch.digest === batchDigest) return snapshot(run);
    if (run.status !== "active" || start !== run.state.tick) {
      throw new ApiError(409, "The input batch is out of sequence.");
    }
    const elapsed = now - Number(run.started_ms) - Number(run.pause_total_ms);
    const batchTime = (start + inputs.length) * 1000 / dive.tickRate;
    if (batchTime > elapsed + clockSlack || elapsed - batchTime > idleLimit) {
      throw new ApiError(409, "The input batch is outside the ranked timing window.");
    }

    for (const input of inputs) {
      dive.step(run.state, input);
      if (run.state.over) break;
    }
    run.input_digest = digest(run.input_digest + batchDigest);
    run.last_batch = {start, digest: batchDigest};
    if (run.state.over) {
      run.status = "verified";
      if (run.state.score >= 1000) {
        const repeated = await db.query(`
          SELECT id FROM runs WHERE generation = $1 AND input_digest = $2 AND finished_at IS NOT NULL LIMIT 2
        `, [run.generation, run.input_digest]);
        if (repeated.rowCount === 2) {
          run.status = "held";
          run.review_reason = "Repeated high-scoring input sequence";
        }
      }
    }
    await db.query(`
      UPDATE runs SET state = $2, last_batch = $3, input_digest = $4, updated_ms = $5,
        status = $6, score = $7, finished_at = CASE WHEN $7::integer IS NULL THEN NULL ELSE now() END,
        review_reason = $8
      WHERE id = $1
    `, [run.id, run.state, run.last_batch, run.input_digest, now, run.status,
      run.state.over ? run.state.score : null, run.review_reason]);
    return snapshot(run);
  });
  res.json(result);
});

app.post("/api/runs/:id/pause", async (req, res) => {
  exactKeys(req.body, []);
  const result = await withRun(req, async (db, run, now) => {
    if (run.status === "active") {
      await db.query("UPDATE runs SET status = 'paused', paused_ms = $2 WHERE id = $1", [run.id, now]);
      run.status = "paused";
    }
    return snapshot(run);
  });
  res.json(result);
});

app.post("/api/runs/:id/resume", async (req, res) => {
  exactKeys(req.body, []);
  const result = await withRun(req, async (db, run, now) => {
    if (run.status === "paused") {
      await db.query(`
        UPDATE runs SET status = 'active', paused_ms = NULL, updated_ms = $2,
          pause_total_ms = pause_total_ms + $2::bigint - paused_ms WHERE id = $1
      `, [run.id, now]);
      run.status = "active";
    }
    return snapshot(run);
  });
  res.json(result);
});

app.get("/api/runs/:id", async (req, res) => {
  res.json(await withRun(req, (db, run) => snapshot(run)));
});

const rankedRows = `
  WITH verified AS (
    SELECT id, guest_id, nickname, score, finished_at,
      COALESCE('email:' || lower(email), 'guest:' || guest_id::text) AS player_key
    FROM runs LEFT JOIN prize_contacts ON run_id = id
    WHERE status = 'verified' AND generation = $1
  ), best AS (
    SELECT DISTINCT ON (player_key) * FROM verified
    ORDER BY player_key, score DESC, finished_at, id
  ), ranked AS (
    SELECT row_number() OVER (ORDER BY score DESC, finished_at, id)::integer AS rank, * FROM best
  )
`;

function readPage(value) {
  if (value === undefined) return 1;
  if (typeof value !== "string" || !/^[1-9]\d{0,8}$/.test(value)) {
    throw new ApiError(400, "Page must be a positive integer.");
  }
  return Number(value);
}

function pagination(page, totalEntries) {
  const totalPages = Math.max(1, Math.ceil(totalEntries / pageSize));
  return {
    page, pageSize, totalEntries, totalPages,
    previousPage: page > 1 ? Math.min(page - 1, totalPages) : null,
    nextPage: page < totalPages ? page + 1 : null
  };
}

app.get("/api/leaderboard", async (req, res) => {
  const page = readPage(req.query.page);
  const run = req.query.run ?? null;
  if (run !== null && (typeof run !== "string" || !uuidPattern.test(run))) {
    throw new ApiError(400, "Invalid run ID.");
  }
  const result = await transaction(async db => {
    const current = await generation(db, "FOR SHARE");
    const guest = await findGuest(db, req);
    const {rows: [board]} = await db.query(rankedRows + `
      SELECT (SELECT count(*)::integer FROM ranked) AS total,
        COALESCE((
          SELECT json_agg(entry ORDER BY rank) FROM (
            SELECT rank, nickname, score FROM ranked ORDER BY rank LIMIT $5 OFFSET $3
          ) AS entry
        ), '[]'::json) AS entries,
        (
          SELECT json_build_object('rank', rank, 'score', score) FROM ranked
          WHERE guest_id = $2 AND player_key = (
            SELECT player_key FROM verified
            WHERE guest_id = $2 AND ($4::uuid IS NULL OR id = $4)
            ORDER BY finished_at DESC, id DESC LIMIT 1
          )
        ) AS personal
    `, [current, guest, (page - 1) * pageSize, run, pageSize]);
    return {entries: board.entries, personal: board.personal, ...pagination(page, board.total)};
  });
  res.json(result);
});

app.get("/api/admin/leaderboard", async (req, res) => {
  const page = readPage(req.query.page);
  const heldPage = readPage(req.query.heldPage);
  const result = await transaction(async db => {
    const current = await generation(db, "FOR SHARE");
    const {rows: [board]} = await db.query(rankedRows + `
      SELECT (SELECT count(*)::integer FROM ranked) AS total,
        COALESCE((
          SELECT json_agg(entry ORDER BY rank) FROM (
            SELECT rank, ranked.id AS run_id, nickname, score, finished_at, email
            FROM ranked LEFT JOIN prize_contacts ON run_id = ranked.id ORDER BY rank LIMIT $3 OFFSET $2
          ) AS entry
        ), '[]'::json) AS entries
    `, [current, (page - 1) * pageSize, pageSize]);
    const {rows: [held]} = await db.query(`
      WITH pending AS (
        SELECT id AS run_id, nickname, score, finished_at, review_reason, email
        FROM runs LEFT JOIN prize_contacts ON run_id = id WHERE generation = $1 AND status = 'held'
      )
      SELECT (SELECT count(*)::integer FROM pending) AS total,
        COALESCE((
          SELECT json_agg(entry ORDER BY finished_at, run_id) FROM (
            SELECT * FROM pending ORDER BY finished_at, run_id LIMIT $3 OFFSET $2
          ) AS entry
        ), '[]'::json) AS entries
    `, [current, (heldPage - 1) * pageSize, pageSize]);
    return {
      generation: current, entries: board.entries, ...pagination(page, board.total),
      held: held.entries, heldPagination: pagination(heldPage, held.total)
    };
  });
  res.json(result);
});

app.post("/api/admin/leaderboard/reset", async (req, res) => {
  exactKeys(req.body, ["generation"]);
  if (!Number.isInteger(req.body.generation)) throw new ApiError(400, "Supply the current leaderboard generation.");
  const result = await transaction(async db => {
    const current = await generation(db, "FOR UPDATE");
    if (current !== req.body.generation) throw new ApiError(409, "The leaderboard has already changed.");
    const count = await db.query("SELECT count(*)::integer AS total FROM runs WHERE generation = $1 AND finished_at IS NOT NULL", [current]);
    const removedResults = count.rows[0].total;
    await db.query("DELETE FROM runs WHERE generation = $1", [current]);
    await db.query("UPDATE leaderboard SET generation = generation + 1 WHERE singleton");
    await db.query("INSERT INTO leaderboard_resets (generation, removed_results) VALUES ($1, $2)", [current, removedResults]);
    return {generation: current + 1, removedResults};
  });
  res.json(result);
});

app.use("/api", (req, res) => res.status(404).json({error: "Endpoint not found."}));
app.use((error, req, res, next) => {
  if (error instanceof ApiError) {
    rejectedRequests.set(error.status, (rejectedRequests.get(error.status) || 0) + 1);
    return res.status(error.status).json({error: error.message});
  }
  if (error.type === "entity.too.large") return res.status(413).json({error: "Request too large."});
  if (error.type === "entity.parse.failed") return res.status(400).json({error: "Malformed JSON."});
  console.error("Request failed", req.method, error.code || error.name);
  res.status(500).json({error: "The game service is temporarily unavailable."});
});

async function cleanExpired() {
  const now = Date.now();
  await pool.query(`
    DELETE FROM runs WHERE (status = 'active' AND updated_ms < $1)
      OR (status = 'paused' AND paused_ms < $2)
  `, [now - idleLimit, now - pauseLimit]);
  await pool.query("DELETE FROM guests WHERE expires_at < now()");
}

async function start() {
  await transaction(async db => {
    await db.query("SELECT pg_advisory_xact_lock(631408)");
    await db.query(readFileSync(path.join(__dirname, "schema.sql"), "utf8"));
  });
  setInterval(() => {
    const now = Date.now();
    for (const [key, window] of limits) {
      if (now >= window.until) limits.delete(key);
    }
    if (rejectedRequests.size) {
      console.info("API rejections by status", Object.fromEntries(rejectedRequests));
      rejectedRequests.clear();
    }
    cleanExpired().catch(error => console.error("Run cleanup failed", error.code || error.name));
  }, 60_000).unref();
  app.listen(port, process.env.BIND_ADDRESS || "127.0.0.1", () => console.log("Krkn listening on port", port));
}

start().catch(async error => {
  console.error("Krkn failed to start", error.code || error.name);
  await pool.end();
  process.exitCode = 1;
});
