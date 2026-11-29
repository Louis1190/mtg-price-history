#!/usr/bin/env node
// The two summary steps of the daily job (lib/summary.mjs says what the files are).
//
//   node summary.mjs make --from <state dir> --out <dir> --settings <summary-settings.json> --repo <owner/name>
//                         [--site <https address of the site>] [--min-cards <n>] [--report <file>]
//   node summary.mjs tidy --pointer <summary.json> --repo <owner/name> [--report <file>]
//
// make: builds the day's files from the state, reads them back and checks them against the state, then either uploads them to the release
//   `summary` and checks that GitHub holds files of those sizes (settings `where`: "release"), or puts them in <out>/site/summary/ ("pages").
//   <out>/site/summary.json, the pointer, is written LAST: it never names a file that is not there. Whatever fails, exit 1 and no pointer; the
//   workflow lets this step fail, so the day's prices are never held back, and the plugins carry on with the files they have.
//   With `off` true, only a pointer that says so is written: nothing is built or uploaded.
// tidy: AFTER the site has been deployed. Notes how many times each file of the release has been downloaded (GitHub counts it; it is the only
//   measure of how many devices read the summary), then deletes the files no longer needed (lib/summary.mjs planTidy).

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
	CARD_LIST_NAME, CURRENCIES, DAYS_BACK, FINISHES, MAX_EXTRA_CARDS, SUMMARY_FORMAT,
	cardKey, cardListName, chooseCardList, dayName, decodeCardList, decodeDay, encodeCardList, encodeDay, pairsOfState, parseSettings, planTidy,
} from "./lib/summary.mjs";
import { dayOf, decodeSeries } from "./lib/series-codec.mjs";
import { readMetaFile, readShards } from "./lib/shards.mjs";

export const RELEASE_TAG = "summary";
const RELEASE_NOTES = "The price summary the plugin reads for the 7-day change of a list or deck: a card list and one file of prices per currency. Replaced by the daily job; the file summary.json on the site names the current ones.";
// A currency with fewer cards than this is a broken day (about 107 000 have a price in each, late 2026).
const MIN_CARDS = 60000;
// A day's file was about 0.33 MB and the card list 0.83 MB (late 2026): far above that, something is wrong, and every device would download it.
const MAX_FILE_BYTES = 3 * 1024 * 1024;

const command = process.argv[2];
const args = {};
for (let i = 3; i < process.argv.length; i += 2) args[process.argv[i].slice(2)] = process.argv[i + 1];

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const RETRY_PAUSE_MS = Number(process.env.RETRY_PAUSE ?? 15) * 1000;
const report = (value) => {
	if (args.report) writeFileSync(args.report, JSON.stringify(value, null, 1) + "\n");
	console.log(JSON.stringify(value));
};

function gh(...ghArgs) {
	return execFileSync("gh", [...ghArgs, "--repo", args.repo], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Up to 3 tries, with a pause between them. `isFinal(error)` = an answer that another try would not change. */
function retrying(what, run, isFinal = () => false) {
	let last;
	for (let attempt = 1; attempt <= 3; attempt++) {
		try {
			return run();
		} catch (error) {
			last = error;
			if (isFinal(error)) break;
			console.error(`attempt ${attempt}: ${what} failed: ${String(error.stderr || error.message).trim().slice(0, 300)}`);
			if (attempt < 3) pause(attempt * RETRY_PAUSE_MS);
		}
	}
	throw last;
}

const noSuchRelease = (error) => /release not found/i.test(String(error.stderr));

/** The assets of the release, or null when there is no release yet. Any other failure throws. */
function releaseAssets() {
	try {
		const text = retrying("listing the release", () => gh("release", "view", RELEASE_TAG, "--json", "assets"), noSuchRelease);
		return JSON.parse(text).assets;
	} catch (error) {
		if (noSuchRelease(error)) return null;
		throw error;
	}
}

/**
 * The card list in use, to keep it (a new one is a download for every device), or null when there is none yet. A list that exists but cannot be
 * read STOPS the step: making a new one because of a passing fault would send it to every device.
 */
async function previousCardList(settings, work) {
	if (settings.where === "release") {
		const assets = releaseAssets() ?? [];
		const lists = assets.filter((a) => CARD_LIST_NAME.test(a.name)).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
		if (!lists.length) return null;
		retrying("downloading the card list", () => gh("release", "download", RELEASE_TAG, "--pattern", lists[0].name, "--dir", work, "--clobber"));
		return decodeCardList(gunzipSync(readFileSync(join(work, lists[0].name)))).keys;
	}
	if (!args.site) return null;
	const get = async (url) => {
		const res = await fetch(url, { cache: "no-store" });
		if (res.status === 404) return null;
		if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
		return Buffer.from(await res.arrayBuffer());
	};
	const pointer = await get(`${args.site}/summary.json`);
	if (!pointer) return null;
	const { cards, where } = JSON.parse(pointer.toString("utf8"));
	if (!cards) return null;
	const list = await get(`${where || `${args.site}/summary`}/${cards}`);
	return list ? decodeCardList(gunzipSync(list)).keys : null;
}

/** What a series must give, read in another way than lib/summary.mjs does (all its points, the way the plugin's chart reads them). */
function expectedPair(rec, asOfDay) {
	const points = decodeSeries(rec);
	const last = points[points.length - 1];
	if (!last || last[0] < asOfDay - 1) return null;
	const target = last[0] - DAYS_BACK;
	let before;
	for (const point of points) {
		if (point[0] > target) break;
		before = point;
	}
	return before && target - before[0] <= 3 ? [last[1], before[1]] : null;
}

/** The check, on the bytes that will be sent: every card of the state with a comparison is there with exactly its prices, and nothing else is. */
function verifyDay(cardBytes, dayBytes, state, asOfDay, currency, shared) {
	const list = decodeCardList(gunzipSync(cardBytes));
	const day = decodeDay(gunzipSync(dayBytes));
	const problems = [];
	if (day.currency !== currency || day.asOfDay !== asOfDay || day.daysBack !== DAYS_BACK) problems.push("the header is not that of this day and currency");
	if (!day.listTag.equals(list.tag) || day.listCount !== list.keys.length) problems.push("the day does not go with the card list");
	if (list.keys.some((k, i) => i > 0 && !(list.keys[i - 1] < k))) problems.push("the card list is not ascending");
	const keys = [...list.keys, ...day.extra];
	if (new Set(keys).size !== keys.length) problems.push("a card is there twice");
	const rowOf = new Map(keys.map((k, i) => [k, day.rows[i]]));
	const vendor = CURRENCIES[currency].vendor;
	const seen = new Set();
	let cards = 0;
	let sharedSeen = 0;
	const counts = new Map();
	for (const byCard of state.values()) for (const sid of byCard.keys()) counts.set(cardKey(sid), (counts.get(cardKey(sid)) ?? 0) + 1);
	for (const byCard of state.values()) {
		for (const [sid, recs] of byCard) {
			const key = cardKey(sid);
			const wanted = FINISHES.map((f) => (recs[`${vendor}.${f}`] ? expectedPair(recs[`${vendor}.${f}`], asOfDay) : null));
			if (!wanted.some(Boolean)) continue;
			if (counts.get(key) > 1) {
				sharedSeen++;
				continue;
			}
			cards++;
			seen.add(key);
			if (JSON.stringify(rowOf.get(key)) !== JSON.stringify(wanted)) problems.push(`${sid}: ${JSON.stringify(rowOf.get(key))} where the state says ${JSON.stringify(wanted)}`);
			if (problems.length > 20) return { problems, cards };
		}
	}
	keys.forEach((key, i) => {
		if (!seen.has(key) && day.rows[i].some(Boolean)) problems.push(`${key} has a price the state does not give`);
	});
	if (sharedSeen > 0 && !shared) problems.push("cards share a key and were not reported");
	return { problems, cards };
}

async function make() {
	for (const needed of ["from", "out", "settings", "repo"]) if (!args[needed]) throw new Error(`--${needed} is missing`);
	const settings = parseSettings(JSON.parse(readFileSync(args.settings, "utf8")));
	const site = join(args.out, "site");
	mkdirSync(site, { recursive: true });
	const pointerFile = join(site, "summary.json");
	if (settings.off) {
		writeFileSync(pointerFile, JSON.stringify({ v: SUMMARY_FORMAT, off: true, everyDays: settings.everyDays }) + "\n");
		report({ ok: true, off: true });
		return;
	}
	const minCards = args["min-cards"] ? Number(args["min-cards"]) : MIN_CARDS;
	const meta = readMetaFile(args.from);
	const asOfDay = dayOf(meta.asOf);
	const state = readShards(args.from);
	const work = join(args.out, "work");
	const files = join(args.out, "files");
	mkdirSync(work, { recursive: true });
	mkdirSync(files, { recursive: true });

	const byCurrency = Object.fromEntries(Object.keys(CURRENCIES).map((c) => [c, pairsOfState(state, asOfDay, c)]));
	const today = new Set(Object.values(byCurrency).flatMap((r) => [...r.pairs.keys()]));
	const previous = await previousCardList(settings, work);
	const { list, extra, reused } = chooseCardList(previous, today, MAX_EXTRA_CARDS);
	const listRaw = encodeCardList(list);
	const listName = cardListName(listRaw);
	const listBytes = gzipSync(listRaw, { level: 9 });
	writeFileSync(join(files, listName), listBytes);

	const result = { ok: false, asOf: meta.asOf, where: settings.where, everyDays: settings.everyDays, cardList: { name: listName, cards: list.length, bytes: listBytes.length, reused }, extraCards: extra.length, currencies: {} };
	const wanted = [listName];
	for (const currency of Object.keys(CURRENCIES)) {
		const raw = encodeDay({ currency, asOfDay, listTag: listRaw.subarray(6, 10), list, extra, pairs: byCurrency[currency].pairs });
		const name = dayName(raw, currency, asOfDay);
		const bytes = gzipSync(raw, { level: 9 });
		writeFileSync(join(files, name), bytes);
		// Read again from the disk: what is checked is what will be sent.
		const { problems, cards } = verifyDay(readFileSync(join(files, listName)), readFileSync(join(files, name)), state, asOfDay, currency, byCurrency[currency].shared);
		if (cards < minCards) problems.push(`only ${cards} cards have a price (at least ${minCards} expected)`);
		if (bytes.length > MAX_FILE_BYTES || listBytes.length > MAX_FILE_BYTES) problems.push("a file is far larger than it should be");
		result.currencies[currency] = problems.length ? { ok: false, cards, problems: problems.slice(0, 5) } : { ok: true, name, cards, bytes: bytes.length, sharedKeys: byCurrency[currency].shared };
		if (!problems.length) wanted.push(name);
	}
	// One currency failing (a vendor missing that day) leaves the other in place; the pointer then names only that one.
	if (wanted.length === 1) {
		report(result);
		throw new Error("no currency passed its checks: nothing is published");
	}

	let where = settings.where;
	if (settings.where === "release") {
		if (releaseAssets() === null) retrying("creating the release", () => gh("release", "create", RELEASE_TAG, "--title", "Price summary", "--latest=false", "--notes", RELEASE_NOTES));
		for (const name of wanted) {
			const path = join(files, name);
			const size = statSync(path).size;
			retrying(`uploading ${name}`, () => {
				const held = () => releaseAssets()?.find((a) => a.name === name && a.size === size);
				// A name is made from its content: a file already there under it, with its size, is that file.
				if (held()) return;
				gh("release", "upload", RELEASE_TAG, path, "--clobber");
				if (!held()) throw new Error("GitHub does not list the file with the size sent");
			});
		}
		where = `https://github.com/${args.repo}/releases/download/${RELEASE_TAG}`;
	} else if (settings.where === "pages") {
		mkdirSync(join(site, "summary"), { recursive: true });
		for (const name of wanted) writeFileSync(join(site, "summary", name), readFileSync(join(files, name)));
		where = "";
	} else {
		throw new Error("an outside address is named in the settings: this job does not know how to put files there");
	}

	const pointer = { v: SUMMARY_FORMAT, asOf: meta.asOf, where, everyDays: settings.everyDays, off: false, cards: listName };
	for (const [currency, r] of Object.entries(result.currencies)) if (r.ok) pointer[currency] = r.name;
	writeFileSync(pointerFile, JSON.stringify(pointer) + "\n");
	result.ok = true;
	report(result);
}

function tidy() {
	for (const needed of ["pointer", "repo"]) if (!args[needed]) throw new Error(`--${needed} is missing`);
	const pointer = JSON.parse(readFileSync(args.pointer, "utf8"));
	const assets = releaseAssets();
	if (!assets) {
		report({ downloads: {}, deleted: [] });
		return;
	}
	const downloads = Object.fromEntries(assets.map((a) => [a.name, a.downloadCount]));
	// A pointer without file names (off, or a hand-made one) must not make everything look unused.
	const doomed = pointer.cards ? planTidy(assets, pointer) : [];
	const deleted = [];
	for (const name of doomed) {
		retrying(`deleting ${name}`, () => gh("release", "delete-asset", RELEASE_TAG, name, "--yes"));
		deleted.push(name);
	}
	report({ downloads, deleted });
}

try {
	if (command === "make") await make();
	else if (command === "tidy") tidy();
	else {
		console.error("usage: node summary.mjs make|tidy …");
		process.exit(2);
	}
} catch (error) {
	console.error(error.stderr ? String(error.stderr) : error.stack || error.message);
	process.exit(1);
}
