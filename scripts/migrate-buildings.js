/**
 * One-time EnviroCore Firestore ownership/schema migration.
 *
 * Safe by default: dry-run only. Pass --apply to write changes.
 * Required environment:
 *   GOOGLE_APPLICATION_CREDENTIALS=/absolute/path/to/service-account.json
 *   FIREBASE_UID=<Firebase Authentication UID>
 *
 * Run from backend repo:
 *   node scripts/migrate-buildings.js
 *   node scripts/migrate-buildings.js --apply
 */
const fs = require("node:fs");
const path = require("node:path");
const admin = require("firebase-admin");

const targetUid = process.env.FIREBASE_UID;
const credentialsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
const apply = process.argv.includes("--apply");

if (!targetUid) {
  console.error("Missing FIREBASE_UID environment variable.");
  process.exit(1);
}
if (!credentialsPath || !fs.existsSync(credentialsPath)) {
  console.error("Set GOOGLE_APPLICATION_CREDENTIALS to your local service-account JSON file.");
  process.exit(1);
}

const serviceAccount = require(path.resolve(credentialsPath));
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const db = admin.firestore();

function asNumber(value, field, docId) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`Document ${docId} has invalid ${field}; stopping without writing.`);
  }
  return number;
}

async function main() {
  const snapshot = await db.collection("buildings").get();
  const changes = [];

  for (const doc of snapshot.docs) {
    const data = doc.data();
    if (data.uid && data.uid !== targetUid) {
      throw new Error(`Document ${doc.id} belongs to a different UID. No writes were made.`);
    }

    const electricity = asNumber(data.electricity_kwh, "electricity_kwh", doc.id);
    const waterRaw = data.water_liters ?? data.water_litres;
    const water = asNumber(waterRaw, "water_liters/water_litres", doc.id);
    const paper = asNumber(data.paper_kg, "paper_kg", doc.id);
    const carbon = electricity * 0.5 + water * 0.002 + paper * 1.5;

    changes.push({
      id: doc.id,
      name: data.name ?? "(unnamed)",
      needsUid: data.uid !== targetUid,
      legacyWaterField: data.water_liters === undefined && data.water_litres !== undefined,
      carbon,
      ref: doc.ref
    });
  }

  console.log(`Found ${snapshot.size} building document(s).`);
  console.table(changes.map(({ id, name, needsUid, legacyWaterField, carbon }) =>
    ({ id, name, needsUid, legacyWaterField, recalculatedCarbon: carbon })
  ));

  if (!apply) {
    console.log("DRY RUN ONLY. No Firestore data was changed. Re-run with --apply to proceed.");
    return;
  }

  // Export a local backup before the first write.
  const backupPath = path.resolve(process.cwd(), `buildings-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  const backup = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  fs.writeFileSync(backupPath, JSON.stringify(backup, null, 2), { mode: 0o600 });
  console.log(`Backup written to ${backupPath}`);

  for (let offset = 0; offset < changes.length; offset += 400) {
    const batch = db.batch();
    for (const item of changes.slice(offset, offset + 400)) {
      const original = snapshot.docs.find(doc => doc.id === item.id).data();
      const water = original.water_liters ?? original.water_litres;
      const update = {
        uid: targetUid,
        water_liters: Number(water),
        carbon: item.carbon
      };
      if (original.water_litres !== undefined) {
        update.water_litres = admin.firestore.FieldValue.delete();
      }
      batch.set(item.ref, update, { merge: true });
      if (original.water_litres !== undefined) {
        batch.update(item.ref, { water_liters: Number(water), water_litres: admin.firestore.FieldValue.delete() });
      }
    }
    await batch.commit();
  }

  console.log(`Migration complete: ${changes.length} document(s) assigned to the target UID and normalized.`);
}

main()
  .catch(error => {
    console.error("Migration stopped:", error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await admin.app().delete();
  });
