/**
 * stamp-demo-flavor.js
 * Stamps fresh builtAt / expiresAt timestamps into build-flavor.json
 * (both Electron root and @nexus/engine) prior to packaging a marketer demo build.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const expiryDays = Number(process.env.DEMO_EXPIRY_DAYS) || 45;
const now = Date.now();
const payload = {
  demoBuild: true,
  channel: "marketer-test",
  expiryDays,
  builtAt: new Date(now).toISOString(),
  expiresAt: new Date(now + expiryDays * 24 * 60 * 60 * 1000).toISOString(),
};

const targets = [
  path.resolve(__dirname, "../build-flavor.json"),
  path.resolve(__dirname, "../node_modules/@nexus/engine/src/build-flavor.json"),
  path.resolve(__dirname, "../../../private_engine/src/build-flavor.json"),
];

for (const t of targets) {
  if (fs.existsSync(path.dirname(t))) {
    fs.writeFileSync(t, JSON.stringify(payload, null, 2) + "\n", "utf8");
    console.log(`✅ Stamped demo flavor (${expiryDays}d expiry) -> ${t}`);
  }
}
