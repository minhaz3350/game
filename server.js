"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const HOST = process.env.HOST || "0.0.0.0";
const PORT = Number(process.env.PORT || 3000);
const SESSION_TTL_MS = 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;

const SIGNUP_BONUS_NEW_USER_AG = 35;
const SIGNUP_BONUS_INVITER_AG = 50;
const INVITER_EARNING_SHARE_RATE = 0.05;

const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, "data");
const STORE_FILE = path.join(DATA_DIR, "store.json");

const MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon"
};

let db = loadDb();
let writeTimer = null;

const server = http.createServer(async (req, res) => {
    try {
        setCorsHeaders(res);

        if (req.method === "OPTIONS") {
            res.writeHead(204);
            res.end();
            return;
        }

        const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

        if (url.pathname.startsWith("/api/")) {
            await handleApi(req, res, url);
            return;
        }

        await serveStatic(req, res, url.pathname);
    } catch (error) {
        sendJson(res, 500, {
            ok: false,
            error: "server_error",
            detail: error instanceof Error ? error.message : "Unknown error"
        });
    }
});

server.listen(PORT, HOST, () => {
    console.log(`AG GAME API running at http://${HOST}:${PORT}`);
});

function handleApi(req, res, url) {
    const { pathname } = url;

    if (req.method === "GET" && pathname === "/api/health") {
        return sendJson(res, 200, {
            ok: true,
            now: new Date().toISOString(),
            live: liveStats(),
            totalUsers: Object.keys(db.users).length,
            totalClaims: db.claims.length
        });
    }

    if (req.method === "GET" && pathname === "/api/stats/live") {
        return sendJson(res, 200, {
            ok: true,
            ...liveStats(),
            totalUsers: Object.keys(db.users).length,
            totalClaims: db.claims.length
        });
    }

    if (req.method === "POST" && pathname === "/api/session/ping") {
        return readJson(req)
            .then((body) => {
                const sessionId = normalizeSessionId(body.sessionId);
                upsertSession(sessionId, normalizeWallet(body.wallet));
                scheduleSave();
                sendJson(res, 200, {
                    ok: true,
                    sessionId,
                    ...liveStats()
                });
            })
            .catch((error) => sendJson(res, 400, { ok: false, error: "invalid_json", detail: error.message }));
    }

    if (req.method === "POST" && pathname === "/api/referral/visit") {
        return readJson(req)
            .then((body) => {
                const code = normalizeReferralCode(body.code);

                if (!code) {
                    sendJson(res, 400, { ok: false, error: "invalid_referral_code" });
                    return;
                }

                db.referralVisits[code] = Number(db.referralVisits[code] || 0) + 1;
                scheduleSave();

                sendJson(res, 200, {
                    ok: true,
                    code,
                    visits: db.referralVisits[code]
                });
            })
            .catch((error) => sendJson(res, 400, { ok: false, error: "invalid_json", detail: error.message }));
    }

    if (req.method === "GET" && pathname.startsWith("/api/referral/")) {
        const code = normalizeReferralCode(decodeURIComponent(pathname.replace("/api/referral/", "")));

        if (!code) {
            return sendJson(res, 404, { ok: false, error: "not_found" });
        }

        const ownerWallet = db.referralCodes[code] || null;
        const owner = ownerWallet ? db.users[ownerWallet] : null;

        return sendJson(res, 200, {
            ok: true,
            code,
            visits: Number(db.referralVisits[code] || 0),
            signups: owner ? owner.totalReferrals : 0
        });
    }

    if (req.method === "POST" && pathname === "/api/user/sync") {
        return readJson(req)
            .then((body) => {
                const wallet = normalizeWallet(body.wallet);

                if (!wallet) {
                    sendJson(res, 400, { ok: false, error: "invalid_wallet" });
                    return;
                }

                const sessionId = normalizeSessionId(body.sessionId);
                const user = getOrCreateUser(wallet);
                const referredByCode = normalizeReferralCode(body.referredByCode);

                const referralApplied = assignReferralIfEligible(user, referredByCode);
                touchUser(user);
                upsertSession(sessionId, wallet);
                scheduleSave();

                sendJson(res, 200, {
                    ok: true,
                    referralApplied,
                    sessionId,
                    user: serializeUser(user),
                    live: liveStats()
                });
            })
            .catch((error) => sendJson(res, 400, { ok: false, error: "invalid_json", detail: error.message }));
    }

    if (req.method === "GET" && pathname.startsWith("/api/user/")) {
        const wallet = normalizeWallet(decodeURIComponent(pathname.replace("/api/user/", "")));

        if (!wallet || !db.users[wallet]) {
            return sendJson(res, 404, { ok: false, error: "user_not_found" });
        }

        return sendJson(res, 200, {
            ok: true,
            user: serializeUser(db.users[wallet]),
            live: liveStats()
        });
    }

    if (req.method === "POST" && pathname === "/api/game/earn") {
        return readJson(req)
            .then((body) => {
                const wallet = normalizeWallet(body.wallet);
                const earnedAg = clampAg(Number(body.earnedAg || 0));

                if (!wallet) {
                    sendJson(res, 400, { ok: false, error: "invalid_wallet" });
                    return;
                }

                if (!(earnedAg > 0)) {
                    sendJson(res, 400, { ok: false, error: "invalid_earned_amount" });
                    return;
                }

                const user = getOrCreateUser(wallet);
                user.totalEarnedAg = clampAg(user.totalEarnedAg + earnedAg);
                user.sessionEarnedAg = clampAg(user.sessionEarnedAg + earnedAg);
                user.pendingClaimAg = clampAg(user.pendingClaimAg + earnedAg);

                let inviterShareAg = 0;

                if (user.referredByWallet && db.users[user.referredByWallet]) {
                    const inviter = db.users[user.referredByWallet];
                    inviterShareAg = clampAg(earnedAg * INVITER_EARNING_SHARE_RATE);
                    inviter.totalEarnedAg = clampAg(inviter.totalEarnedAg + inviterShareAg);
                    inviter.referralBonusAg = clampAg(inviter.referralBonusAg + inviterShareAg);
                    inviter.pendingClaimAg = clampAg(inviter.pendingClaimAg + inviterShareAg);
                    touchUser(inviter);
                }

                touchUser(user);
                scheduleSave();

                sendJson(res, 200, {
                    ok: true,
                    earnedAg,
                    inviterShareAg,
                    user: serializeUser(user),
                    live: liveStats()
                });
            })
            .catch((error) => sendJson(res, 400, { ok: false, error: "invalid_json", detail: error.message }));
    }

    if (req.method === "POST" && pathname === "/api/rewards/claim") {
        return readJson(req)
            .then((body) => {
                const wallet = normalizeWallet(body.wallet);

                if (!wallet) {
                    sendJson(res, 400, { ok: false, error: "invalid_wallet" });
                    return;
                }

                const user = getOrCreateUser(wallet);
                const pending = clampAg(user.pendingClaimAg);

                if (!(pending > 0)) {
                    sendJson(res, 400, {
                        ok: false,
                        error: "no_pending_rewards",
                        user: serializeUser(user)
                    });
                    return;
                }

                const claimTicket = {
                    id: crypto.randomUUID(),
                    wallet: user.wallet,
                    amountAg: pending,
                    status: "queued",
                    createdAt: new Date().toISOString()
                };

                user.pendingClaimAg = 0;
                user.lastClaimId = claimTicket.id;
                user.lastClaimAt = claimTicket.createdAt;
                touchUser(user);

                db.claims.unshift(claimTicket);
                db.claims = db.claims.slice(0, 5000);
                scheduleSave();

                sendJson(res, 200, {
                    ok: true,
                    claimTicket,
                    user: serializeUser(user)
                });
            })
            .catch((error) => sendJson(res, 400, { ok: false, error: "invalid_json", detail: error.message }));
    }

    sendJson(res, 404, { ok: false, error: "not_found" });
}

async function serveStatic(req, res, pathname) {
    let requestedPath = pathname;

    if (requestedPath === "/") {
        requestedPath = "/index.html";
    }

    const safePath = path.normalize(requestedPath).replace(/^([.][.][/\\])+/, "");
    const filePath = path.join(ROOT_DIR, safePath);

    if (!filePath.startsWith(ROOT_DIR)) {
        sendText(res, 403, "Forbidden");
        return;
    }

    try {
        const stat = await fs.promises.stat(filePath);

        if (stat.isDirectory()) {
            sendText(res, 403, "Forbidden");
            return;
        }

        const ext = path.extname(filePath).toLowerCase();
        const mimeType = MIME_TYPES[ext] || "application/octet-stream";
        const content = await fs.promises.readFile(filePath);

        res.writeHead(200, {
            "Content-Type": mimeType,
            "Cache-Control": "no-cache"
        });
        res.end(content);
    } catch (error) {
        if (error && error.code === "ENOENT") {
            sendText(res, 404, "Not Found");
            return;
        }

        throw error;
    }
}

function readJson(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let received = 0;

        req.on("data", (chunk) => {
            received += chunk.length;

            if (received > MAX_BODY_BYTES) {
                reject(new Error("payload_too_large"));
                req.destroy();
                return;
            }

            chunks.push(chunk);
        });

        req.on("end", () => {
            if (!chunks.length) {
                resolve({});
                return;
            }

            try {
                const text = Buffer.concat(chunks).toString("utf8");
                resolve(JSON.parse(text));
            } catch (error) {
                reject(new Error("invalid_json"));
            }
        });

        req.on("error", (error) => {
            reject(error);
        });
    });
}

function getOrCreateUser(wallet) {
    if (db.users[wallet]) {
        return db.users[wallet];
    }

    const referralCode = createUniqueReferralCode();
    const now = new Date().toISOString();

    db.users[wallet] = {
        wallet,
        referralCode,
        referredByCode: null,
        referredByWallet: null,
        totalEarnedAg: 0,
        sessionEarnedAg: 0,
        pendingClaimAg: 0,
        referralBonusAg: 0,
        totalReferrals: 0,
        lastClaimId: null,
        lastClaimAt: null,
        createdAt: now,
        updatedAt: now
    };

    db.referralCodes[referralCode] = wallet;
    return db.users[wallet];
}

function assignReferralIfEligible(user, referredByCode) {
    if (!referredByCode || user.referredByCode) {
        return false;
    }

    if (user.referralCode === referredByCode) {
        return false;
    }

    const inviterWallet = db.referralCodes[referredByCode];

    if (!inviterWallet || inviterWallet === user.wallet || !db.users[inviterWallet]) {
        return false;
    }

    const inviter = db.users[inviterWallet];

    user.referredByCode = referredByCode;
    user.referredByWallet = inviterWallet;

    user.totalEarnedAg = clampAg(user.totalEarnedAg + SIGNUP_BONUS_NEW_USER_AG);
    user.pendingClaimAg = clampAg(user.pendingClaimAg + SIGNUP_BONUS_NEW_USER_AG);

    inviter.totalReferrals = Number(inviter.totalReferrals || 0) + 1;
    inviter.totalEarnedAg = clampAg(inviter.totalEarnedAg + SIGNUP_BONUS_INVITER_AG);
    inviter.referralBonusAg = clampAg(inviter.referralBonusAg + SIGNUP_BONUS_INVITER_AG);
    inviter.pendingClaimAg = clampAg(inviter.pendingClaimAg + SIGNUP_BONUS_INVITER_AG);

    touchUser(inviter);
    touchUser(user);

    return true;
}

function upsertSession(sessionId, wallet) {
    db.sessions[sessionId] = {
        wallet: wallet || null,
        lastSeenMs: Date.now()
    };
}

function cleanupSessions() {
    const now = Date.now();

    for (const [sessionId, session] of Object.entries(db.sessions)) {
        if (!session || now - Number(session.lastSeenMs || 0) > SESSION_TTL_MS) {
            delete db.sessions[sessionId];
        }
    }
}

function liveStats() {
    cleanupSessions();

    const activeWallets = new Set();

    for (const session of Object.values(db.sessions)) {
        if (session && session.wallet) {
            activeWallets.add(session.wallet);
        }
    }

    const onlinePlayers = Math.max(activeWallets.size, Math.floor(activeWallets.size * 1.2));

    let communityPayoutAg = 0;

    for (const user of Object.values(db.users)) {
        communityPayoutAg += Number(user.totalEarnedAg || 0);
    }

    return {
        onlinePlayers,
        communityPayoutAg: clampAg(communityPayoutAg)
    };
}

function serializeUser(user) {
    return {
        wallet: user.wallet,
        referralCode: user.referralCode,
        referredByCode: user.referredByCode,
        totalEarnedAg: clampAg(user.totalEarnedAg),
        sessionEarnedAg: clampAg(user.sessionEarnedAg),
        pendingClaimAg: clampAg(user.pendingClaimAg),
        referralBonusAg: clampAg(user.referralBonusAg),
        totalReferrals: Number(user.totalReferrals || 0),
        lastClaimId: user.lastClaimId || null,
        lastClaimAt: user.lastClaimAt || null,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt
    };
}

function normalizeWallet(value) {
    if (typeof value !== "string") {
        return null;
    }

    const trimmed = value.trim().toLowerCase();
    return /^0x[a-f0-9]{40}$/.test(trimmed) ? trimmed : null;
}

function normalizeReferralCode(value) {
    if (typeof value !== "string") {
        return null;
    }

    const code = value.trim().toUpperCase();
    return /^AG[A-Z0-9]{4,12}$/.test(code) ? code : null;
}

function normalizeSessionId(value) {
    if (typeof value === "string" && /^[a-zA-Z0-9-]{8,80}$/.test(value)) {
        return value;
    }

    return crypto.randomUUID();
}

function createUniqueReferralCode() {
    let code = "";

    do {
        code = `AG${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
    } while (db.referralCodes[code]);

    return code;
}

function touchUser(user) {
    user.updatedAt = new Date().toISOString();
}

function clampAg(value) {
    if (!Number.isFinite(value)) {
        return 0;
    }

    return Math.max(0, Math.round(value * 1_000_000) / 1_000_000);
}

function setCorsHeaders(res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function sendText(res, status, text) {
    res.writeHead(status, {
        "Content-Type": "text/plain; charset=utf-8"
    });
    res.end(text);
}

function sendJson(res, status, data) {
    res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
    });
    res.end(JSON.stringify(data));
}

function loadDb() {
    const defaults = {
        users: {},
        referralCodes: {},
        referralVisits: {},
        claims: [],
        sessions: {}
    };

    try {
        if (!fs.existsSync(DATA_DIR)) {
            fs.mkdirSync(DATA_DIR, { recursive: true });
        }

        if (!fs.existsSync(STORE_FILE)) {
            fs.writeFileSync(STORE_FILE, JSON.stringify(defaults, null, 2), "utf8");
            return defaults;
        }

        const raw = fs.readFileSync(STORE_FILE, "utf8");
        const parsed = JSON.parse(raw);

        return {
            users: parsed.users || {},
            referralCodes: parsed.referralCodes || {},
            referralVisits: parsed.referralVisits || {},
            claims: Array.isArray(parsed.claims) ? parsed.claims : [],
            sessions: parsed.sessions || {}
        };
    } catch (error) {
        console.error("Failed to load DB, starting with defaults.", error);
        return defaults;
    }
}

function scheduleSave() {
    if (writeTimer) {
        clearTimeout(writeTimer);
    }

    writeTimer = setTimeout(saveDb, 150);
}

function saveDb() {
    writeTimer = null;

    try {
        if (!fs.existsSync(DATA_DIR)) {
            fs.mkdirSync(DATA_DIR, { recursive: true });
        }

        const tempFile = `${STORE_FILE}.tmp`;
        fs.writeFileSync(tempFile, JSON.stringify(db, null, 2), "utf8");
        fs.renameSync(tempFile, STORE_FILE);
    } catch (error) {
        console.error("Failed to persist DB:", error);
    }
}

process.on("SIGINT", () => {
    saveDb();
    process.exit(0);
});

process.on("SIGTERM", () => {
    saveDb();
    process.exit(0);
});
