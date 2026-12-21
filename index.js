const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");

const app = express();
app.use(cors({ origin: process.env.FRONTEND_ORIGIN || true, methods: ["GET", "POST", "DELETE", "OPTIONS"], allowedHeaders: ["Content-Type", "Authorization"] }));
app.use(express.json({ limit: "32kb" }));

let db = null;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    db = admin.firestore();
    console.log("Firebase Admin initialized");
  } else {
    console.warn("FIREBASE_SERVICE_ACCOUNT_JSON is not configured; data routes return 503");
  }
} catch (error) {
  console.error("Firebase Admin initialization failed:", error.message);
}

function calculateCarbon(b) {
  return b.electricity_kwh * 0.5 + b.water_liters * 0.002 + b.paper_kg * 1.5;
}

async function requireFirebaseUser(req, res, next) {
  if (!admin.apps.length || !db) return res.status(503).json({ error: "Database is not configured. Set FIREBASE_SERVICE_ACCOUNT_JSON." });
  const match = (req.headers.authorization || "").match(/^Bearer (.+)$/i);
  if (!match) return res.status(401).json({ error: "Missing Firebase ID token" });
  try {
    req.user = { uid: (await admin.auth().verifyIdToken(match[1])).uid };
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired Firebase ID token" });
  }
}

app.get("/api/health", (_req, res) => res.json({ ok: true, app: "envirocore-backend", database_configured: Boolean(db) }));

app.get("/buildings", requireFirebaseUser, async (req, res) => {
  try {
    const snap = await db.collection("buildings").where("uid", "==", req.user.uid).get();
    res.json(snap.docs.map(doc => ({ id: doc.id, ...doc.data() })));
  } catch (error) {
    console.error("Load buildings failed:", error);
    res.status(500).json({ error: "Unable to load buildings" });
  }
});

app.post("/building", requireFirebaseUser, async (req, res) => {
  const { name, electricity_kwh, water_liters, paper_kg } = req.body || {};
  const values = [electricity_kwh, water_liters, paper_kg];
  if (typeof name !== "string" || !name.trim()) return res.status(400).json({ error: "Building name required" });
  if (!values.every(v => Number.isFinite(v) && v >= 0)) return res.status(400).json({ error: "Usage values must be non-negative numbers" });
  const building = {
    name: name.trim(), electricity_kwh, water_liters, paper_kg,
    carbon: calculateCarbon({ electricity_kwh, water_liters, paper_kg }),
    uid: req.user.uid,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  };
  try {
    const ref = await db.collection("buildings").add(building);
    const saved = await ref.get();
    res.status(201).json({ success: true, building: { id: ref.id, ...saved.data() } });
  } catch (error) {
    console.error("Save building failed:", error);
    res.status(500).json({ error: "Unable to save building" });
  }
});

app.delete("/buildings", requireFirebaseUser, async (req, res) => {
  try {
    const snap = await db.collection("buildings").where("uid", "==", req.user.uid).get();
    for (let i = 0; i < snap.docs.length; i += 450) {
      const batch = db.batch();
      snap.docs.slice(i, i + 450).forEach(doc => batch.delete(doc.ref));
      await batch.commit();
    }
    res.json({ success: true, deleted: snap.size });
  } catch (error) {
    console.error("Delete buildings failed:", error);
    res.status(500).json({ error: "Unable to delete buildings" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => console.log("EnviroCore API listening on", PORT));
