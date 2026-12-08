const crypto = require("node:crypto");
const { promisify } = require("node:util");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const { DatabaseSync } = require("node:sqlite");

const app = express();
const port = Number(process.env.PORT) || 3000;
const sessionDurationSeconds = 7 * 24 * 60 * 60;
const sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32);
const scrypt = promisify(crypto.scrypt);
const databasePath = process.env.SQLITE_DB_PATH || path.join(__dirname, "data", "mjr.sqlite");

fs.mkdirSync(path.dirname(databasePath), { recursive: true });
const database = new DatabaseSync(databasePath);
database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL,
        password_salt TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS orders (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        order_number TEXT NOT NULL UNIQUE,
        customer_name TEXT NOT NULL,
        email TEXT NOT NULL,
        phone TEXT NOT NULL,
        address TEXT NOT NULL,
        payment_method TEXT NOT NULL,
        total REAL NOT NULL,
        date TEXT NOT NULL,
        payment_status TEXT NOT NULL DEFAULT 'not_required'
            CHECK (payment_status IN ('not_required', 'test_paid', 'pending', 'paid', 'failed', 'expired')),
        gateway_session_id TEXT UNIQUE
    );
    CREATE TABLE IF NOT EXISTS order_items (
        id INTEGER PRIMARY KEY,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        item_number INTEGER NOT NULL,
        product_name TEXT NOT NULL,
        category TEXT NOT NULL,
        spec TEXT NOT NULL,
        unit_price REAL NOT NULL CHECK (unit_price >= 0),
        UNIQUE (order_id, item_number)
    );
`);

function migrateLegacyOrderItems() {
    const hasLegacyItems = database.prepare("PRAGMA table_info(orders)")
        .all()
        .some(column => column.name === "items_json");
    if (!hasLegacyItems) return;

    const orders = database.prepare("SELECT id, items_json FROM orders").all();
    const insertItem = database.prepare(`
        INSERT INTO order_items (order_id, item_number, product_name, category, spec, unit_price)
        VALUES (?, ?, ?, ?, ?, ?)
    `);

    database.exec("BEGIN IMMEDIATE");
    try {
        for (const order of orders) {
            let items;
            try {
                items = JSON.parse(order.items_json);
            } catch (error) {
                throw new Error(`Could not migrate product data for order ${order.id}.`, { cause: error });
            }
            if (!Array.isArray(items)) {
                throw new Error(`Could not migrate product data for order ${order.id}: items are not a list.`);
            }
            items.forEach((item, index) => {
                if (!item || typeof item.name !== "string" ||
                    typeof item.category !== "string" || typeof item.spec !== "string" ||
                    !Number.isFinite(item.price) || item.price < 0) {
                    throw new Error(`Could not migrate invalid product data for order ${order.id}.`);
                }
                insertItem.run(order.id, index + 1, item.name, item.category, item.spec, item.price);
            });
        }
        database.exec("ALTER TABLE orders DROP COLUMN items_json");
        database.exec("COMMIT");
    } catch (error) {
        database.exec("ROLLBACK");
        throw error;
    }
}

function migratePaymentOptions() {
    const table = database.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'orders'"
    ).get();
    const columns = database.prepare("PRAGMA table_info(orders)").all();
    const hasPaymentStatus = columns.some(column => column.name === "payment_status");
    const hasGatewaySessionId = columns.some(column => column.name === "gateway_session_id");
    const hasPaymentMethodConstraint = /CHECK\s*\(\s*payment_method/i.test(table.sql);
    if (!hasPaymentMethodConstraint && hasPaymentStatus && hasGatewaySessionId) return;

    const paymentStatus = hasPaymentStatus
        ? `CASE
            WHEN payment_status IN ('not_required', 'test_paid', 'pending', 'paid', 'failed', 'expired')
                THEN payment_status
            WHEN payment_method = 'Local Test Payment' THEN 'test_paid'
            ELSE 'not_required'
        END`
        : "CASE WHEN payment_method = 'Local Test Payment' THEN 'test_paid' ELSE 'not_required' END";
    const gatewaySessionId = hasGatewaySessionId ? "gateway_session_id" : "NULL";

    database.exec("PRAGMA foreign_keys = OFF");
    try {
        database.exec("BEGIN IMMEDIATE");
        database.exec(`
            CREATE TABLE orders_local_test_migration (
                id INTEGER PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id),
                order_number TEXT NOT NULL UNIQUE,
                customer_name TEXT NOT NULL,
                email TEXT NOT NULL,
                phone TEXT NOT NULL,
                address TEXT NOT NULL,
                payment_method TEXT NOT NULL,
                total REAL NOT NULL,
                date TEXT NOT NULL,
                payment_status TEXT NOT NULL DEFAULT 'not_required'
                    CHECK (payment_status IN ('not_required', 'test_paid', 'pending', 'paid', 'failed', 'expired')),
                gateway_session_id TEXT UNIQUE
            );
            INSERT INTO orders_local_test_migration (
                id, user_id, order_number, customer_name, email, phone, address,
                payment_method, total, date, payment_status, gateway_session_id
            )
            SELECT
                id, user_id, order_number, customer_name, email, phone, address,
                payment_method, total, date, ${paymentStatus}, ${gatewaySessionId}
            FROM orders;
            DROP TABLE orders;
            ALTER TABLE orders_local_test_migration RENAME TO orders;
        `);
        database.exec("COMMIT");
    } catch (error) {
        database.exec("ROLLBACK");
        throw error;
    } finally {
        database.exec("PRAGMA foreign_keys = ON");
    }
}

migrateLegacyOrderItems();
migratePaymentOptions();
const orphanedItems = database.prepare(`
    DELETE FROM order_items
    WHERE NOT EXISTS (
        SELECT 1 FROM orders WHERE orders.id = order_items.order_id
    )
`).run();
if (orphanedItems.changes > 0) {
    console.warn(`Removed ${orphanedItems.changes} orphaned order item(s).`);
}
database.exec(`
    CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders(user_id);
    CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items(order_id);
`);

app.use(express.json({ limit: "32kb" }));
app.use("/assets", express.static(path.join(__dirname, "assets")));

const productCatalog = new Map([
    ["acer aspire 15", { category: "Laptops", spec: "Intel Core i5 | 8GB RAM |  512GB SSD", price: 52990 }],
    ["Forge X Gaming PC", { category: "Pre-built PCs", spec: "Ryzen 7 | RTX 4070 | 32GB RAM", price: 50000 }],
    ["MSI B650 Mainboard", { category: "PC Parts", spec: "AM5 | DDR5 | Wi-Fi 6E", price: 10990 }],
    ["HP Color LaserJet Pro M254dw", { category: "Printers", spec: "Wireless Color Printer", price: 15990 }],
    ["MacBook Air pro (Base M5)", { category: "Laptops", spec: "apple M5 | 16GB RAM | 512GB SSD", price: 144990 }],
    ["Pulse Gaming PC", { category: "Pre-built PCs", spec: "Ryzen 5 | RTX 4060 | 16GB RAM", price: 30000 }],
    ["NVIDIA GeForce GTX 1080 Ti Founders Edition", { category: "PC Parts", spec: "12GB Graphics Card", price: 5000 }],
    ["AMD Ryzen 7 3700x", { category: "PC Parts", spec: "Multiple Ports", price: 8695 }],
    ["Logitech G213 Prodigy RGB Keyboard", { category: "Accessories", spec: "Full-size wired gaming keyboard | RGB lighting", price: 3490 }],
    ["Redragon K552 Kumara Mechanical Keyboard", { category: "Accessories", spec: "Tenkeyless mechanical keyboard | RGB lighting", price: 1890 }],
    ["Logitech G502 HERO Gaming Mouse", { category: "Accessories", spec: "Wired gaming mouse | Adjustable DPI", price: 2990 }],
    ["Razer DeathAdder Essential Mouse", { category: "Accessories", spec: "Wired optical gaming mouse", price: 1490 }],
    ["HyperX Cloud Stinger 2 Gaming Headset", { category: "Accessories", spec: "Wired over-ear gaming headset/headphones | 3.5mm connection", price: 3490 }],
    ["JBL Quantum 100 Gaming Headphones", { category: "Accessories", spec: "Wired over-ear headphones | Detachable microphone", price: 1990 }],
    ["Lenovo IdeaPad Slim 3 15", { category: "Laptops", spec: "Ryzen 5 7530U | 8GB RAM | 512GB SSD", price: 36990 }],
    ["ASUS VivoBook 15", { category: "Laptops", spec: "Intel Core i5 | 16GB RAM | 512GB SSD", price: 42990 }],
    ["Acer Nitro V 15 Gaming Laptop", { category: "Laptops", spec: "Intel Core i5 | RTX 4050 | 16GB RAM | 512GB SSD", price: 57990 }],
    ["MSI MAG Infinite S3 Gaming PC", { category: "Pre-built PCs", spec: "Intel Core i5 | RTX 4060 | 16GB RAM | 1TB SSD", price: 74990 }],
    ["Acer Nitro 50 Gaming Desktop", { category: "Pre-built PCs", spec: "Intel Core i5 | RTX 4060 | 16GB RAM | 1TB SSD", price: 77990 }],
    ["Epson EcoTank L3250 All-in-One Printer", { category: "Printers", spec: "Wireless refillable ink tank | Print, scan, copy", price: 10990 }],
    ["Canon PIXMA G3770 All-in-One Printer", { category: "Printers", spec: "Wireless ink tank | Print, scan, copy", price: 11490 }],
    ["Brother DCP-T420W Ink Tank Printer", { category: "Printers", spec: "Wireless ink tank | Print, scan, copy", price: 10490 }],
    ["TP-Link Archer MR200 4G LTE Modem Router", { category: "Networking", spec: "4G LTE SIM modem router | Dual-band Wi-Fi", price: 5490 }],
    ["ZTE MF286R 4G LTE Router", { category: "Networking", spec: "4G LTE modem router | Wi-Fi connectivity", price: 4990 }],
    ["Kingston Fury Beast 16GB DDR4 RAM", { category: "PC Parts", spec: "16GB memory | DDR4-3200 desktop module", price: 2490 }],
    ["Corsair Vengeance LPX 32GB DDR4 RAM", { category: "PC Parts", spec: "32GB memory | DDR4-3200 desktop kit", price: 4990 }],
    ["WD Blue SN580 1TB M.2 NVMe SSD", { category: "PC Parts", spec: "1TB M.2 2280 NVMe solid-state drive", price: 4490 }],
    ["Kingston NV2 500GB M.2 NVMe SSD", { category: "PC Parts", spec: "500GB M.2 2280 NVMe solid-state drive", price: 2190 }],
    ["Crucial BX500 1TB SATA SSD", { category: "PC Parts", spec: "1TB 2.5-inch SATA solid-state drive", price: 3490 }],
    ["Samsung 870 EVO 500GB SATA SSD", { category: "PC Parts", spec: "500GB 2.5-inch SATA solid-state drive", price: 3490 }],
    ["Seagate BarraCuda 2TB HDD", { category: "PC Parts", spec: "2TB 3.5-inch SATA hard disk drive", price: 4190 }],
    ["WD Blue 1TB HDD", { category: "PC Parts", spec: "1TB 3.5-inch SATA hard disk drive", price: 2990 }],
    ["Arctic P12 PWM 120mm Case Fan", { category: "PC Parts", spec: "120mm PWM case cooling fan", price: 650 }],
    ["Cooler Master SickleFlow 120 ARGB Fan", { category: "PC Parts", spec: "120mm ARGB PWM case cooling fan", price: 990 }],
    ["Corsair CV650 650W Power Supply", { category: "PC Parts", spec: "650W ATX power supply | 80 PLUS Bronze", price: 3890 }],
    ["Cooler Master MWE 750 Bronze V2 PSU", { category: "PC Parts", spec: "750W ATX power supply | 80 PLUS Bronze", price: 4990 }],
    ["ASUS Prime B550M-A WiFi II Motherboard", { category: "PC Parts", spec: "AMD AM4 | Micro-ATX | Wi-Fi", price: 7990 }],
    ["MSI PRO B760M-P DDR4 Motherboard", { category: "PC Parts", spec: "Intel LGA1700 | Micro-ATX | DDR4", price: 7490 }],
    ["MSI GeForce RTX 4060 Ventus 2X 8GB", { category: "PC Parts", spec: "8GB GDDR6 graphics card | NVIDIA GeForce RTX", price: 21990 }],
    ["Sapphire Pulse Radeon RX 7600 8GB", { category: "PC Parts", spec: "8GB GDDR6 graphics card | AMD Radeon", price: 20990 }],
    ["AMD Ryzen 5 5600 Processor", { category: "PC Parts", spec: "6-core desktop CPU | AM4 socket", price: 6990 }],
    ["Intel Core i5-12400F Processor", { category: "PC Parts", spec: "6-core desktop CPU | LGA1700 socket", price: 8490 }]
]);

const demoPaymentMethods = [
    "Demo GCash",
    "Demo Maya",
    "Demo Online Banking",
    "Demo Other E-Wallet"
];

function sessionCookie(value, maxAge) {
    const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
    return `mjrSession=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
}

function createSession(userId) {
    const expiresAt = Math.floor(Date.now() / 1000) + sessionDurationSeconds;
    const payload = `${userId}.${expiresAt}`;
    const signature = crypto.createHmac("sha256", sessionSecret).update(payload).digest("base64url");
    return `${payload}.${signature}`;
}

function getSessionUserId(req) {
    const sessionCookieValue = (req.headers.cookie || "")
        .split(";")
        .map(value => value.trim())
        .find(value => value.startsWith("mjrSession="));
    if (!sessionCookieValue) return null;

    const token = sessionCookieValue.slice("mjrSession=".length);
    const [userId, expiresAt, signature, extra] = token.split(".");
    if (extra || !/^\d+$/.test(userId || "") || !/^\d+$/.test(expiresAt || "")) return null;
    if (Number(expiresAt) <= Math.floor(Date.now() / 1000)) return null;

    const payload = `${userId}.${expiresAt}`;
    const expected = crypto.createHmac("sha256", sessionSecret).update(payload).digest();
    let provided;
    try {
        provided = Buffer.from(signature, "base64url");
    } catch {
        return null;
    }
    if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) return null;
    return Number(userId);
}

function requireAuth(req, res, next) {
    const userId = getSessionUserId(req);
    if (!userId) {
        res.status(401).json({ error: "Please sign in again to continue." });
        return;
    }
    req.userId = userId;
    next();
}

function publicUser(user) {
    return { name: user.name, email: user.email };
}

function isLocalTestPaymentAllowed(req) {
    return process.env.NODE_ENV !== "production" &&
        ["localhost", "127.0.0.1"].includes(req.hostname);
}

function isDemoPaymentMethod(paymentMethod) {
    return paymentMethod === "Local Test Payment" || demoPaymentMethods.includes(paymentMethod);
}

function getXenditAuthorizationHeader() {
    const secretKey = process.env.XENDIT_SECRET_KEY?.trim();
    if (!secretKey) throw new Error("XENDIT_SECRET_KEY is not configured.");
    return `Basic ${Buffer.from(`${secretKey}:`).toString("base64")}`;
}

async function xenditRequest(endpoint, options = {}) {
    const response = await fetch(`https://api.xendit.co${endpoint}`, {
        ...options,
        headers: {
            Authorization: getXenditAuthorizationHeader(),
            "Content-Type": "application/json",
            ...options.headers
        },
        signal: AbortSignal.timeout(15000)
    });
    const result = await response.json().catch(() => null);
    if (!response.ok) {
        const detail = result && (result.message || result.error_code);
        throw new Error(`Xendit API returned HTTP ${response.status}${detail ? `: ${detail}` : ""}.`);
    }
    return result;
}

function xenditReturnUrl(outcome, orderNumber) {
    const configuredBaseUrl = process.env.APP_BASE_URL?.trim();
    if (!configuredBaseUrl) return undefined;

    let returnUrl;
    try {
        returnUrl = new URL("/", configuredBaseUrl);
    } catch (error) {
        throw new Error("APP_BASE_URL must be a valid HTTPS URL.", { cause: error });
    }
    if (returnUrl.protocol !== "https:") {
        if (process.env.NODE_ENV !== "production" &&
            ["localhost", "127.0.0.1", "::1"].includes(returnUrl.hostname)) {
            return undefined;
        }
        throw new Error("APP_BASE_URL must use HTTPS for Xendit return URLs.");
    }
    returnUrl.searchParams.set("xendit", outcome);
    returnUrl.searchParams.set("order", orderNumber);
    return returnUrl.toString();
}

async function createXenditPaymentSession(order) {
    const requestBody = {
        reference_id: order.orderNumber,
        session_type: "PAY",
        mode: "PAYMENT_LINK",
        amount: order.total,
        currency: "PHP",
        country: "PH",
        capture_method: "AUTOMATIC",
        locale: "en",
        description: `MJR Computers order ${order.orderNumber}`,
        items: order.items.map((item, index) => ({
            reference_id: `item${index + 1}`,
            name: item.name,
            description: item.spec,
            type: "PHYSICAL_PRODUCT",
            category: item.category,
            net_unit_amount: item.price,
            quantity: 1,
            currency: "PHP"
        }))
    };
    const successReturnUrl = xenditReturnUrl("success", order.orderNumber);
    const cancelReturnUrl = xenditReturnUrl("cancel", order.orderNumber);
    if (successReturnUrl) requestBody.success_return_url = successReturnUrl;
    if (cancelReturnUrl) requestBody.cancel_return_url = cancelReturnUrl;

    const session = await xenditRequest("/sessions", {
        method: "POST",
        body: JSON.stringify(requestBody)
    });
    let paymentLinkUrl;
    try {
        paymentLinkUrl = new URL(session?.payment_link_url);
    } catch (error) {
        throw new Error("Xendit returned an invalid payment session URL.", { cause: error });
    }
    if (typeof session.payment_session_id !== "string" || paymentLinkUrl.protocol !== "https:") {
        throw new Error("Xendit returned an invalid payment session.");
    }
    return session;
}

function paymentStatusFromXendit(sessionStatus) {
    if (sessionStatus === "COMPLETED") return "paid";
    if (sessionStatus === "EXPIRED") return "expired";
    if (sessionStatus === "CANCELED") return "failed";
    if (sessionStatus === "ACTIVE") return "pending";
    return null;
}

app.get("/api/config", (req, res) => {
    res.json({
        localTestPaymentEnabled: isLocalTestPaymentAllowed(req),
        xenditEnabled: Boolean(process.env.XENDIT_SECRET_KEY?.trim())
    });
});

app.get("/", (req, res) => res.sendFile(path.join(__dirname, "MJR_WEB.html")));
app.get("/MJR_WEB.html", (req, res) => res.sendFile(path.join(__dirname, "MJR_WEB.html")));

app.post("/api/webhooks/xendit/session", (req, res) => {
    const callbackToken = process.env.XENDIT_CALLBACK_TOKEN?.trim();
    if (!callbackToken) {
        res.status(503).json({ error: "Xendit webhook verification is not configured." });
        return;
    }
    const providedToken = req.get("x-callback-token") || "";
    const providedBuffer = Buffer.from(providedToken);
    const expectedBuffer = Buffer.from(callbackToken);
    if (providedBuffer.length !== expectedBuffer.length ||
        !crypto.timingSafeEqual(providedBuffer, expectedBuffer)) {
        res.status(401).json({ error: "Invalid Xendit callback token." });
        return;
    }

    const { event, data } = req.body || {};
    if (event !== "payment_session.completed" && event !== "payment_session.expired") {
        res.sendStatus(204);
        return;
    }
    if (!data || typeof data.reference_id !== "string" ||
        typeof data.payment_session_id !== "string") {
        res.status(400).json({ error: "Invalid Xendit session webhook payload." });
        return;
    }

    const order = database.prepare(`
        SELECT order_number, gateway_session_id, payment_status
        FROM orders
        WHERE order_number = ? AND payment_method = 'Xendit'
    `).get(data.reference_id);
    if (!order) {
        res.status(404).json({ error: "Xendit order was not found." });
        return;
    }
    if (order.gateway_session_id !== data.payment_session_id) {
        res.status(409).json({ error: "Xendit session does not match the order." });
        return;
    }

    const paymentStatus = event === "payment_session.completed" ? "paid" : "expired";
    if (paymentStatus === "paid") {
        database.prepare(`
            UPDATE orders SET payment_status = 'paid'
            WHERE order_number = ? AND gateway_session_id = ?
        `).run(order.order_number, order.gateway_session_id);
    } else if (order.payment_status === "pending") {
        database.prepare(`
            UPDATE orders SET payment_status = 'expired'
            WHERE order_number = ? AND gateway_session_id = ? AND payment_status = 'pending'
        `).run(order.order_number, order.gateway_session_id);
    }
    res.sendStatus(204);
});

app.post("/api/register", async (req, res) => {
    const { name, email, password } = req.body || {};
    if (typeof name !== "string" || !name.trim() ||
        typeof email !== "string" || !email.includes("@") ||
        typeof password !== "string" || password.length < 6) {
        res.status(400).json({ error: "Enter a name, valid email, and password with at least 6 characters." });
        return;
    }

    const passwordSalt = crypto.randomBytes(16).toString("hex");
    const passwordHash = (await scrypt(password, passwordSalt, 64)).toString("hex");
    const result = database.prepare(
        "INSERT INTO users (name, email, password_hash, password_salt) VALUES (?, ?, ?, ?)"
    ).run(name.trim(), email.trim().toLowerCase(), passwordHash, passwordSalt);
    const user = database.prepare("SELECT id, name, email FROM users WHERE id = ?").get(result.lastInsertRowid);
    res.setHeader("Set-Cookie", sessionCookie(createSession(user.id), sessionDurationSeconds));
    res.status(201).json({ user: publicUser(user) });
});

app.post("/api/login", async (req, res) => {
    const { email, password } = req.body || {};
    if (typeof email !== "string" || typeof password !== "string") {
        res.status(400).json({ error: "Enter your email and password." });
        return;
    }

    const user = database.prepare(
        "SELECT id, name, email, password_hash, password_salt FROM users WHERE email = ?"
    ).get(email.trim().toLowerCase());
    if (!user) {
        res.status(401).json({ error: "Incorrect email or password." });
        return;
    }

    const passwordHash = await scrypt(password, user.password_salt, 64);
    const savedHash = Buffer.from(user.password_hash, "hex");
    if (passwordHash.length !== savedHash.length || !crypto.timingSafeEqual(passwordHash, savedHash)) {
        res.status(401).json({ error: "Incorrect email or password." });
        return;
    }

    res.setHeader("Set-Cookie", sessionCookie(createSession(user.id), sessionDurationSeconds));
    res.json({ user: publicUser(user) });
});

app.get("/api/me", (req, res) => {
    const userId = getSessionUserId(req);
    const user = userId
        ? database.prepare("SELECT id, name, email FROM users WHERE id = ?").get(userId)
        : null;
    res.json({ user: user ? publicUser(user) : null });
});

app.post("/api/logout", (req, res) => {
    res.setHeader("Set-Cookie", sessionCookie("", 0));
    res.json({ success: true });
});

app.post("/api/orders", requireAuth, async (req, res) => {
    const { customerName, email, phone, address, paymentMethod, items } = req.body || {};
    if (paymentMethod === "Xendit" && !process.env.XENDIT_SECRET_KEY?.trim()) {
        res.status(503).json({ error: "Xendit payments are not configured on the server." });
        return;
    }
    if (isDemoPaymentMethod(paymentMethod) && !isLocalTestPaymentAllowed(req)) {
        res.status(403).json({ error: "Demo payment is available only on localhost outside production." });
        return;
    }
    const allowedPaymentMethods = [
        "Cash on Delivery",
        "Local Test Payment",
        ...demoPaymentMethods,
        "Xendit"
    ];
    if (typeof customerName !== "string" || !customerName.trim() ||
        typeof email !== "string" || !email.includes("@") ||
        typeof phone !== "string" || !phone.trim() ||
        typeof address !== "string" || !address.trim() ||
        !allowedPaymentMethods.includes(paymentMethod) ||
        !Array.isArray(items) || items.length === 0 || items.length > 50) {
        res.status(400).json({ error: "Please provide valid checkout details and at least one item." });
        return;
    }

    const validItems = items.every(item =>
        item && typeof item.name === "string" && productCatalog.has(item.name)
    );
    if (!validItems) {
        res.status(400).json({ error: "The order contains invalid product details." });
        return;
    }

    const orderItems = items.map(({ name }) => ({
        name,
        ...productCatalog.get(name)
    }));
    const total = orderItems.reduce((sum, item) => sum + item.price, 0);
    const order = {
        orderNumber: `MJR-${Date.now().toString().slice(-6)}-${crypto.randomInt(1000, 10000)}`,
        customerName: customerName.trim(),
        email: email.trim().toLowerCase(),
        phone: phone.trim(),
        address: address.trim(),
        paymentMethod,
        items: orderItems,
        total,
        date: new Date().toISOString(),
        paymentStatus: paymentMethod === "Xendit"
            ? "pending"
            : isDemoPaymentMethod(paymentMethod) ? "test_paid" : "not_required"
    };
    const insertOrder = database.prepare(`
        INSERT INTO orders (
            user_id, order_number, customer_name, email, phone, address,
            payment_method, total, date, payment_status, gateway_session_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `);
    const insertItem = database.prepare(`
        INSERT INTO order_items (order_id, item_number, product_name, category, spec, unit_price)
        VALUES (?, ?, ?, ?, ?, ?)
    `);
    database.exec("BEGIN IMMEDIATE");
    try {
        const result = insertOrder.run(
            req.userId,
            order.orderNumber,
            order.customerName,
            order.email,
            order.phone,
            order.address,
            order.paymentMethod,
            order.total,
            order.date,
            order.paymentStatus
        );
        order.items.forEach((item, index) => {
            insertItem.run(result.lastInsertRowid, index + 1, item.name, item.category, item.spec, item.price);
        });
        database.exec("COMMIT");
    } catch (error) {
        database.exec("ROLLBACK");
        throw error;
    }

    if (paymentMethod === "Xendit") {
        try {
            const session = await createXenditPaymentSession(order);
            const update = database.prepare(`
                UPDATE orders SET gateway_session_id = ?
                WHERE order_number = ? AND user_id = ?
            `).run(session.payment_session_id, order.orderNumber, req.userId);
            if (update.changes !== 1) {
                throw new Error("Could not attach the Xendit session to the order.");
            }
            order.paymentUrl = session.payment_link_url;
        } catch (error) {
            database.prepare(`
                UPDATE orders SET payment_status = 'failed'
                WHERE order_number = ? AND user_id = ?
            `).run(order.orderNumber, req.userId);
            const detail = error instanceof Error ? error.message : "Unknown Xendit error.";
            console.error("Could not create Xendit payment session:", detail);
            res.status(502).json({
                error: `Could not start Xendit checkout: ${detail}`
            });
            return;
        }
    }

    res.status(201).json(order);
});

app.get("/api/orders/:orderNumber/payment-status", requireAuth, async (req, res) => {
    const order = database.prepare(`
        SELECT order_number, payment_method, payment_status, gateway_session_id
        FROM orders
        WHERE order_number = ? AND user_id = ?
    `).get(req.params.orderNumber, req.userId);
    if (!order) {
        res.status(404).json({ error: "Order not found." });
        return;
    }
    if (order.payment_method !== "Xendit" || order.payment_status !== "pending" ||
        !order.gateway_session_id) {
        res.json({ orderNumber: order.order_number, paymentStatus: order.payment_status });
        return;
    }

    try {
        const session = await xenditRequest(
            `/sessions/${encodeURIComponent(order.gateway_session_id)}`
        );
        if (session.payment_session_id !== order.gateway_session_id ||
            session.reference_id !== order.order_number) {
            throw new Error("Xendit returned a session that does not match the order.");
        }
        const paymentStatus = paymentStatusFromXendit(session.status);
        if (paymentStatus && paymentStatus !== order.payment_status) {
            database.prepare(`
                UPDATE orders SET payment_status = ?
                WHERE order_number = ? AND gateway_session_id = ? AND payment_status = 'pending'
            `).run(paymentStatus, order.order_number, order.gateway_session_id);
            order.payment_status = paymentStatus;
        }
        res.json({ orderNumber: order.order_number, paymentStatus: order.payment_status });
    } catch (error) {
        console.error("Could not verify Xendit payment status:", error.message);
        res.status(502).json({ error: "Could not verify payment status with Xendit." });
    }
});

app.use((error, req, res, next) => {
    console.error("Request failed:", error);
    if (res.headersSent) {
        next(error);
        return;
    }
    if (error.code === "ERR_SQLITE_ERROR" && error.errcode === 2067 &&
        error.message.includes("users.email")) {
        res.status(409).json({ error: "This email already has an account. Please sign in." });
        return;
    }
    if (error instanceof SyntaxError && "body" in error) {
        res.status(400).json({ error: "The request data is not valid JSON." });
        return;
    }
    res.status(500).json({ error: "The server could not complete the request. Check the server terminal for details." });
});

app.listen(port, "0.0.0.0", () => {
    console.log(`SQLite database: ${databasePath}`);
    console.log(`MJR store running at http://localhost:${port}`);
});
