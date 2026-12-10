#!/usr/bin/env node
// Puts the game online on your free Cloudflare account, or updates it. Run from the repo folder:
//
//   node scripts/setup.mjs                first time: sets everything up and fills the song bank
//   node scripts/setup.mjs                later: uploads the newest code (the song bank is kept)
//   node scripts/setup.mjs --upkeep            monthly upkeep: new code, fresh VocaDB ratings and top 1500,
//                                              fixed video links, and 500 more random songs (about 8 minutes)
//   node scripts/setup.mjs --more-random 500   just adds 500 more random songs to the random pool
//   node scripts/setup.mjs --refresh-views     just counts views for songs that don't have them yet
//   node scripts/setup.mjs --favorites         just adds every song by the producers in scripts/favorite-producers.json
//
// It remembers your database, site address and admin password in worker/.deploy.json (not part of git).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { ranked, randomSample, producerSongs, songsById, upload, bankStatus, pruneRanks, checkYoutubeKey } from "./bank.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKER = `${ROOT}worker`;
const STATE_FILE = `${WORKER}/.deploy.json`;
const DEPLOY_TOML = `${WORKER}/wrangler.deploy.toml`;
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

// 6. Song bank. Play stats (solve rates) live in their own table, so none of this touches them.
const sentIds = new Set();
const sendSongs = async (songs) => {
  for (const s of songs) sentIds.add(s.id);
  for (let tries = 0; ; tries++) {
    try { return await upload(songs, state.url, state.adminToken); } catch (err) {
      if (tries >= 4) fail(`Song upload failed: ${err.message}\nRun this again later.`);
      console.log("The site may still be starting up, trying again in 10 seconds…");
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
};
const fromVocaDB = async (what, fn) => {
  try { return await fn(); } catch (err) { fail(`Couldn't get ${what} from VocaDB: ${err.message}\nRun this again later to retry.`); }
};
// YouTube views need a free API key (README: "YouTube views"). Asked once, kept in worker/.deploy.json.
// Google API keys look like "AIza" + 35 letters/digits/-/_. Pulling the key out of whatever was pasted drops
// spaces, quotes, and the invisible characters some terminals add around a paste.
const cleanKey = (text) => String(text || "").match(/AIza[0-9A-Za-z_-]{35}/)?.[0] || null;
const KEY_LOOKS_WRONG = `That doesn't look like a YouTube API key. A key starts with "AIza" and is 39 characters long.\n` +
  `Copy it from console.cloud.google.com > APIs & Services > Credentials (click "Show key"), not the key's name or a client ID.`;
const keyArg = opt("--youtube-key");
if (keyArg != null) {
  if (keyArg === "none") state.youtubeKey = "";
  else if (cleanKey(keyArg)) state.youtubeKey = cleanKey(keyArg);
  else fail(KEY_LOOKS_WRONG);
  save();
}
if (state.youtubeKey && cleanKey(state.youtubeKey) !== state.youtubeKey) { state.youtubeKey = cleanKey(state.youtubeKey) ?? undefined; save(); }
const askKey = async (question) => {
  for (;;) {
    const text = await ask(question);
    if (!text || text.toLowerCase() === "r") return text;
    if (cleanKey(text)) return cleanKey(text);
    console.log(KEY_LOOKS_WRONG);
  }
};
const shown = (key) => `${key.slice(0, 6)}…${key.slice(-3)}`;
let keyChecked = false;
const youtubeKey = async () => {
  if (state.youtubeKey == null) {
    console.log("\nSongs are ranked by views. To count YouTube views, paste a YouTube API key (see the README, \"YouTube views\").");
    const typed = await askKey("YouTube API key (or just press Enter to count NicoNico views only): ");
    state.youtubeKey = typed.toLowerCase() === "r" ? "" : typed;
    save();
  }
  // Test the key before the long download, and let it be fixed or replaced right here.
  while (state.youtubeKey && !keyChecked) {
    const problem = await checkYoutubeKey(state.youtubeKey);
    if (!problem) { console.log(`YouTube key ${shown(state.youtubeKey)} works.`); break; }
    console.log(`\n\x1b[33mThe YouTube key ${shown(state.youtubeKey)} didn't work.\x1b[0m ${problem}\n`);
    const answer = await askKey("Paste a new key, or type r to try this key again after fixing it, or press Enter to skip YouTube views this time: ");
    if (!answer) return undefined;
    if (answer.toLowerCase() !== "r") { state.youtubeKey = answer; save(); }
  }
  keyChecked = true;
  return state.youtubeKey || undefined;
};
let current = 0;
try { current = (await (await fetch(`${state.url}/api/songs`)).json()).length; } catch { /* site still starting */ }
const upkeep = args.includes("--upkeep") || args.includes("--rebuild-bank");
const firstTime = !current;
let moreRandom = Number(opt("--more-random") || 0);
if (firstTime || upkeep) {
  const key = await youtubeKey();
  say(`${firstTime ? "Building" : "Refreshing"} the 1500 most-viewed songs (about 3 minutes)`);
  const top = await fromVocaDB("the top songs", () => ranked(1500, { youtubeKey: key }));
  say(`Uploading ${top.length} songs`);
  const at = await sendSongs(top);
  if (!firstTime && at) {
    const n = await pruneRanks(state.url, state.adminToken, at);
    if (n) console.log(`${n} songs dropped out of the top 1500, so they left the easy/medium/hard pools.`);
  }
  moreRandom ||= 500;
}
// Producers whose every song should be in the game (scripts/favorite-producers.json). Added on the first build,
// on every --upkeep (to pick up new songs), or alone with --favorites.
const FAVORITES_FILE = new URL("./favorite-producers.json", import.meta.url);
if (firstTime || upkeep || args.includes("--favorites")) {
  let names = [];
  try { names = JSON.parse(readFileSync(FAVORITES_FILE, "utf8")).producers || []; } catch { /* no list */ }
  if (names.length) {
    say(`Adding every song by ${names.join(", ")}`);
    const favs = await fromVocaDB("the favorite producers' songs", async () => producerSongs(names, { youtubeKey: await youtubeKey() }));
    await sendSongs(favs);
    console.log(`${favs.length} songs by favorite producers are in the bank. They play from the ranked pools and when a lobby picks them as favorites (not from the random pool).`);
  }
}
if (moreRandom) {
  say(`Adding ${moreRandom} random songs to the random pool (about ${Math.ceil(moreRandom / 300) + 1} minutes)`);
  const extra = await fromVocaDB("random songs", async () => randomSample(moreRandom, undefined, { youtubeKey: await youtubeKey() }));
  await sendSongs(extra);
}
// Songs banked before view counts existed (or whose counts failed) get them now, on --upkeep or --refresh-views.
if ((upkeep && !firstTime) || args.includes("--refresh-views")) {
  let entries = [];
  try { entries = await (await fetch(`${state.url}/api/songs?fresh=${Date.now()}`)).json(); } catch { /* site busy */ }
  const missing = entries.filter((e) => e.vw == null && !sentIds.has(e.i)).map((e) => e.i);
  if (missing.length) {
    say(`Counting views for ${missing.length} older songs (about ${Math.ceil(missing.length / 50)} minutes)`);
    const songs = await fromVocaDB("older songs", async () => songsById(missing, { youtubeKey: await youtubeKey() }));
    await sendSongs(songs);
  }
}
try {
  const c = await bankStatus(state.url, state.adminToken);
  console.log(`\nSong bank: ${c.total} songs. Easy ${c.easy}, medium ${c.medium}, hard ${c.hard}, random pool ${c.random}.`);
  if (c.played) console.log(`${c.played} songs have been played so far.`);
  if (c.skippedBrokenVideos) console.log(`${c.skippedBrokenVideos} songs are being skipped because their videos wouldn't play. --upkeep refreshes their links.`);
} catch { /* status is just for show */ }

say("Done!");
console.log(`Your game is at: \x1b[1m${state.url}\x1b[0m\nSend that link to your friends.\nUpload new code: node scripts/setup.mjs    Monthly upkeep: node scripts/setup.mjs --upkeep`);
