#!/usr/bin/env node
// Puts the game online on your free Cloudflare account, or updates it. Run from the repo folder:
//
//   node scripts/setup.mjs                first time: sets everything up and fills the song bank
//   node scripts/setup.mjs                later: uploads the newest code (the song bank is kept)
//   node scripts/setup.mjs --more-random 500   also adds 500 more random songs to the random pool
//   node scripts/setup.mjs --rebuild-bank      fetches the ranked songs from VocaDB again (new ratings)
//
// It remembers your database, site address and admin password in worker/.deploy.json (not part of git).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { ranked, randomSample, upload } from "./bank.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKER = `${ROOT}worker`;
const STATE_FILE = `${WORKER}/.deploy.json`;
const DEPLOY_TOML = `${WORKER}/wrangler.deploy.toml`;
const BANK_FILE = `${ROOT}bank.json`;
const DB_NAME = "voca-quiz";
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

const say = (text) => console.log(`\n\x1b[1m== ${text}\x1b[0m`);
const fail = (text) => { console.error(`\n\x1b[31m${text}\x1b[0m`); process.exit(1); };
const npx = process.platform === "win32" ? "npx.cmd" : "npx";

// Run wrangler with the terminal attached (so logins and questions work).
function wrangler(list, { input } = {}) {
  const r = spawnSync(npx, ["wrangler", ...list], { cwd: WORKER, stdio: [input === undefined ? "inherit" : "pipe", "inherit", "inherit"], input });
  return r.status === 0;
}
// Run wrangler and also keep what it printed.
function wranglerCapture(list) {
  return new Promise((resolve) => {
    const child = spawn(npx, ["wrangler", ...list], { cwd: WORKER, stdio: ["inherit", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; process.stdout.write(d); });
    child.on("close", (code) => resolve({ ok: code === 0, out }));
  });
}
const quiet = (list) => spawnSync(npx, ["wrangler", ...list], { cwd: WORKER, encoding: "utf8" });

async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(question);
  rl.close();
  return answer.trim();
}

const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : {};
const save = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n");

// 1. Tools
const major = Number(process.versions.node.split(".")[0]);
if (major < 20) fail(`This needs Node 20 or newer (you have ${process.versions.node}). Get the LTS version from https://nodejs.org and run this again.`);
say("Installing the game's tools (first time takes a minute)");
if (spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["install", "--no-fund", "--no-audit"], { cwd: WORKER, stdio: "inherit" }).status !== 0) fail("npm install failed. Check your internet connection and run this again.");

// 2. Cloudflare login
say("Checking your Cloudflare login");
if (!/You are logged in/i.test(quiet(["whoami"]).stdout || "")) {
  console.log("A browser window will open. Log in to Cloudflare and click Allow, then come back here.");
  if (!wrangler(["login"])) fail("Cloudflare login didn't finish. Run this again to retry.");
}

// 3. Database for the song bank
say("Setting up the song database");
if (!state.databaseId) {
  const list = quiet(["d1", "list", "--json"]);
  try { state.databaseId = JSON.parse(list.stdout.slice(list.stdout.indexOf("["))).find((d) => d.name === DB_NAME)?.uuid; } catch { /* none yet */ }
  if (!state.databaseId) {
    const made = await wranglerCapture(["d1", "create", DB_NAME]);
    state.databaseId = made.out.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0];
    if (!state.databaseId) fail("Couldn't create the database. The message above should say why.");
  }
  save();
}
console.log(`Database: ${DB_NAME} (${state.databaseId})`);
// The real database id goes in a copy of wrangler.toml that git ignores, so pulling new code never conflicts.
writeFileSync(DEPLOY_TOML, readFileSync(`${WORKER}/wrangler.toml`, "utf8")
  .replace(/database_id = ".*"/, `database_id = "${state.databaseId}"`));
const cfg = ["--config", "wrangler.deploy.toml"];
console.log("If it asks \"Ok to proceed?\", press y and Enter.");
if (!wrangler(["d1", "execute", DB_NAME, "--remote", "--file=schema.sql", ...cfg])) fail("Couldn't set up the database tables.");

// 4. Put the site online
say("Uploading the game to Cloudflare");
let deployed = await wranglerCapture(["deploy", ...cfg]);
if (!deployed.ok) {
  // Usually a first-time question (like picking your workers.dev name) that needs the terminal: try again interactively.
  console.log("\nTrying again so Cloudflare can ask its questions…");
  deployed = { ok: wrangler(["deploy", ...cfg]), out: "" };
  if (!deployed.ok) fail("Upload failed. The message above should say why.");
}
const url = deployed.out.match(/https:\/\/[\w.-]+\.workers\.dev/)?.[0];
if (url) state.url = url;
if (!state.url) state.url = (await ask("What address did Cloudflare give the site (https://…workers.dev)? ")).replace(/\/$/, "");
save();

// 5. Admin password for uploading songs (only this computer knows it)
if (!state.adminToken) {
  say("Creating the admin password for song uploads");
  state.adminToken = randomBytes(24).toString("base64url");
  if (!wrangler(["secret", "put", "ADMIN_TOKEN", ...cfg], { input: state.adminToken + "\n" })) { delete state.adminToken; fail("Couldn't save the admin password to Cloudflare."); }
  save();
}

// 6. Song bank
const wantMore = Number(opt("--more-random") || 0);
let songs = [];
let current = 0;
try { current = (await (await fetch(`${state.url}/api/songs`)).json()).length; } catch { /* site still starting */ }
if (!current || args.includes("--rebuild-bank")) {
  say("Building the song bank from VocaDB (takes about 5 minutes; it waits between requests to be polite)");
  try { songs = (await ranked(1500)).concat(await randomSample(500)); } catch (err) {
    fail(`Couldn't get songs from VocaDB: ${err.message}\nThe site is online but has no songs yet. Run this again later to retry.`);
  }
  writeFileSync(BANK_FILE, JSON.stringify(songs));
}
if (wantMore) {
  say(`Adding ${wantMore} more random songs`);
  try { songs = songs.concat(await randomSample(wantMore)); } catch (err) { fail(`Couldn't get songs from VocaDB: ${err.message}`); }
}
if (songs.length) {
  say(`Uploading ${songs.length} songs`);
  for (let tries = 0; ; tries++) {
    try { await upload(songs, state.url, state.adminToken); break; } catch (err) {
      if (tries >= 4) fail(`Song upload failed: ${err.message}\nRun this again later; it will pick up where it left off.`);
      console.log("The site may still be starting up, trying again in 10 seconds…");
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
} else console.log(`\nThe song bank already has ${current} songs, so it was left as is.`);

say("Done!");
console.log(`Your game is at: \x1b[1m${state.url}\x1b[0m\nSend that link to your friends. Run "node scripts/setup.mjs" again any time to upload new code.`);
