// The price trend summary: what the plugin reads to show, on every list and deck, how much its cards moved over DAYS_BACK days, without one file per card.
//
// TWO kinds of file, both gzip, because the card identifiers are most of the weight and do not change from day to day (measured 2026-11-29: about
// 1.2 MB a day per currency with identifiers inside, 0.33 MB without, plus a 0.83 MB card list read once):
//
//   the card list   cards-<tag>.bin.gz            the first 8 bytes of each Scryfall id, ascending. Kept from one day to the next, and made anew only
//                                                 when more than MAX_EXTRA_CARDS cards have appeared since.
//   a day's prices  <usd|eur>-<asOf>-<tag>.bin.gz for each card of the list, in its order, then for the cards that appeared since (whose identifiers
//                                                 it carries itself): which finishes have a price, and for each the price now and DAYS_BACK days before.
//
// Layout (integers little-endian; "varint" = 7 bits a byte, low first, high bit = more):
//   card list   "MPTS", version 1, kind 1, tag[4], count u32, count x 8 bytes
//   day         "MPTS", version 1, kind 2, tag[4], currency u8 (1 usd, 2 eur), days back u8, asOf day u32 (days since 1970), card list tag[4],
//               count of the list u32, count of extra cards u32, extra x 8 bytes, then one row per card:
//               mask u8 (bit 0 normal, 1 foil, 2 etched), then per bit set: varint price now (cents), varint zigzag(price before - price now)
//   tag         the first 4 bytes of the SHA-256 of everything that follows the tag. It is also in the file's name, so a name never gets another
//               content, and a reader knows whether what it holds is what the pointer names.
//
// The pointer, summary.json, is on the site next to the price files: {"v":1,"asOf","where","everyDays","off","cards","usd","eur"}. `where` is the
// address the files are under ("" = in summary/ next to the pointer); `everyDays` and `off` are the two other things that can be changed for every
// installed plugin without an update (data-repo/summary-settings.json). A currency that failed its checks is left out.
//
// The plugin's twin of the decoder is src/core/price-summary.ts, kept in step by price-summary.golden.json (golden.mjs).

import { createHash } from "node:crypto";
import { dateOf, priceOnDay, priceOnOrBefore } from "./series-codec.mjs";

export const SUMMARY_FORMAT = 1;
export const MAGIC = Buffer.from("MPTS", "latin1");
export const KIND_CARDS = 1;
export const KIND_DAY = 2;
export const DAYS_BACK = 7;
export const ID_BYTES = 8;
/** Past this many cards missing from the card list, a new list is made (their identifiers travel in every day file: 8 bytes each, about 24 KB at the limit). */
export const MAX_EXTRA_CARDS = 3000;
/** Currency -> [code in the file, the vendor whose prices it holds]: TCGplayer and Cardmarket are what Scryfall's displayed dollars and euros are. */
export const CURRENCIES = { usd: { code: 1, vendor: "tcg" }, eur: { code: 2, vendor: "cm" } };
export const FINISHES = ["n", "f", "e"];

// The same two tolerances as the plugin's own reading of a series (src/core/price-history.ts): a current price may be from the day before, and the
// earlier one up to 3 days older than asked for (MTGJSON sometimes publishes nothing for a whole day).
const CURRENT_TOLERANCE_DAYS = 1;
const LOOK_BACK_DAYS = 3;

/** One series -> [cents now, cents DAYS_BACK days before], or null when there is no comparison to make. */
export function pricePair(rec, asOfDay) {
	for (let nowDay = asOfDay; nowDay >= asOfDay - CURRENT_TOLERANCE_DAYS; nowDay--) {
		const now = priceOnDay(rec, nowDay);
		if (now === null) continue;
		const before = priceOnOrBefore(rec, nowDay - DAYS_BACK, LOOK_BACK_DAYS);
		return before === null ? null : [now, before];
	}
	return null;
}

/** The 8 bytes that stand for a Scryfall id, as 16 hex characters. null for something that is not a UUID. */
export function cardKey(scryfallId) {
	const hex = String(scryfallId).replace(/-/g, "").toLowerCase();
	return /^[0-9a-f]{32}$/.test(hex) ? hex.slice(0, ID_BYTES * 2) : null;
}

/**
 * Map<key, [pair|null, pair|null, pair|null]> (normal, foil, etched) of every card of the state with at least one comparison in that currency.
 * Two cards that would share a key are both left out (none in 59 899 cards measured), so a key can never give the other card's price.
 */
export function pairsOfState(state, asOfDay, currency) {
	const vendor = CURRENCIES[currency].vendor;
	const owners = new Map();
	const shared = new Set();
	const out = new Map();
	for (const byCard of state.values()) {
		for (const [sid, recs] of byCard) {
			const key = cardKey(sid);
			if (key === null) continue;
			if (owners.has(key)) shared.add(key);
			owners.set(key, sid);
			const pairs = FINISHES.map((f) => (recs[`${vendor}.${f}`] ? pricePair(recs[`${vendor}.${f}`], asOfDay) : null));
			if (pairs.some(Boolean)) out.set(key, pairs);
		}
	}
	for (const key of shared) out.delete(key);
	return { pairs: out, shared: shared.size };
}

/**
 * The card list to use and the cards that are not on it. `previous` (sorted keys) is kept as long as at most `maxExtra` of today's cards are missing
 * from it: a new list is a new download for every device.
 */
export function chooseCardList(previous, today, maxExtra = MAX_EXTRA_CARDS) {
	if (previous) {
		const known = new Set(previous);
		const extra = [...today].filter((key) => !known.has(key)).sort();
		if (extra.length <= maxExtra) return { list: previous, extra, reused: true };
	}
	return { list: [...today].sort(), extra: [], reused: false };
}

function tagOf(body) {
	return createHash("sha256").update(body).digest().subarray(0, 4);
}

function wrap(kind, body) {
	return Buffer.concat([MAGIC, Buffer.from([SUMMARY_FORMAT, kind]), tagOf(body), body]);
}

const keyBytes = (keys) => Buffer.from(keys.join(""), "hex");

export function encodeCardList(list) {
	const count = Buffer.alloc(4);
	count.writeUInt32LE(list.length);
	return wrap(KIND_CARDS, Buffer.concat([count, keyBytes(list)]));
}

function pushVarint(out, n) {
	if (!Number.isSafeInteger(n) || n < 0) throw new Error(`not a whole number: ${n}`);
	while (n > 127) {
		out.push((n % 128) | 128);
		n = Math.floor(n / 128);
	}
	out.push(n);
}

export const zigzag = (n) => (n >= 0 ? n * 2 : -n * 2 - 1);

export function encodeDay({ currency, asOfDay, listTag, list, extra, pairs }) {
	const head = Buffer.alloc(18);
	head.writeUInt8(CURRENCIES[currency].code, 0);
	head.writeUInt8(DAYS_BACK, 1);
	head.writeUInt32LE(asOfDay, 2);
	listTag.copy(head, 6);
	head.writeUInt32LE(list.length, 10);
	head.writeUInt32LE(extra.length, 14);
	const rows = [];
	for (const key of [...list, ...extra]) {
		const found = pairs.get(key);
		const mask = found ? found.reduce((m, p, i) => (p ? m | (1 << i) : m), 0) : 0;
		rows.push(mask);
		if (!found) continue;
		for (const pair of found) {
			if (!pair) continue;
			pushVarint(rows, pair[0]);
			pushVarint(rows, zigzag(pair[1] - pair[0]));
		}
	}
	return wrap(KIND_DAY, Buffer.concat([head, keyBytes(extra), Buffer.from(rows)]));
}

function unwrap(buf, kind) {
	if (buf.length < 10 || !buf.subarray(0, 4).equals(MAGIC)) throw new Error("not a summary file");
	if (buf[4] !== SUMMARY_FORMAT || buf[5] !== kind) throw new Error(`format ${buf[4]} kind ${buf[5]}`);
	const tag = buf.subarray(6, 10);
	const body = buf.subarray(10);
	if (!tagOf(body).equals(tag)) throw new Error("the content does not match its tag");
	return { tag, body };
}

function readKeys(buf, at, count) {
	if (at + count * ID_BYTES > buf.length) throw new Error("cut short");
	const keys = [];
	for (let i = 0; i < count; i++) keys.push(buf.toString("hex", at + i * ID_BYTES, at + (i + 1) * ID_BYTES));
	return keys;
}

export function decodeCardList(buf) {
	const { tag, body } = unwrap(buf, KIND_CARDS);
	const count = body.readUInt32LE(0);
	if (body.length !== 4 + count * ID_BYTES) throw new Error("the length is not that of the count");
	return { tag, keys: readKeys(body, 4, count) };
}

/** rows: one [pair|null, pair|null, pair|null] per card of the list then per extra card, a pair being [now, before]. */
export function decodeDay(buf) {
	const { tag, body } = unwrap(buf, KIND_DAY);
	const code = body.readUInt8(0);
	const currency = Object.keys(CURRENCIES).find((c) => CURRENCIES[c].code === code);
	if (!currency) throw new Error(`unknown currency ${code}`);
	const daysBack = body.readUInt8(1);
	const asOfDay = body.readUInt32LE(2);
	const listTag = body.subarray(6, 10);
	const listCount = body.readUInt32LE(10);
	const extraCount = body.readUInt32LE(14);
	const extra = readKeys(body, 18, extraCount);
	let at = 18 + extraCount * ID_BYTES;
	const varint = () => {
		let value = 0;
		let scale = 1;
		for (;;) {
			if (at >= body.length) throw new Error("cut short");
			const byte = body[at++];
			value += (byte & 127) * scale;
			if (byte < 128) return value;
			scale *= 128;
		}
	};
	const rows = [];
	for (let i = 0; i < listCount + extraCount; i++) {
		if (at >= body.length) throw new Error("cut short");
		const mask = body[at++];
		if (mask > 7) throw new Error(`mask ${mask}`);
		rows.push(
			FINISHES.map((_, f) => {
				if (!(mask & (1 << f))) return null;
				const now = varint();
				const z = varint();
				return [now, now + (z % 2 ? -(z + 1) / 2 : z / 2)];
			})
		);
	}
	if (at !== body.length) throw new Error("bytes left over");
	return { tag, currency, daysBack, asOfDay, listTag, listCount, extra, rows };
}

export const cardListName = (buf) => `cards-${buf.subarray(6, 10).toString("hex")}.bin.gz`;
export const dayName = (buf, currency, asOfDay) => `${currency}-${dateOf(asOfDay)}-${buf.subarray(6, 10).toString("hex")}.bin.gz`;
export const CARD_LIST_NAME = /^cards-[0-9a-f]{8}\.bin\.gz$/;
export const DAY_NAME = /^(usd|eur)-(\d{4}-\d{2}-\d{2})-[0-9a-f]{8}\.bin\.gz$/;

/**
 * Which assets of the release to delete. Kept: whatever the pointer names, the `keepDays` newest day files of each currency (a device may still be
 * reading yesterday's, and the site may still serve yesterday's pointer for a while) and the two newest card lists. Anything with a name that is not
 * ours is left alone. `assets`: [{ name, createdAt }].
 */
export function planTidy(assets, pointer, keepDays = 3) {
	const keep = new Set([pointer?.cards, pointer?.usd, pointer?.eur].filter(Boolean));
	const newestFirst = (a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.name < b.name ? 1 : -1);
	for (const currency of Object.keys(CURRENCIES)) {
		const days = assets.filter((a) => DAY_NAME.exec(a.name)?.[1] === currency);
		// By the day the prices are of, then by upload time.
		days.sort((a, b) => {
			const da = DAY_NAME.exec(a.name)[2];
			const db = DAY_NAME.exec(b.name)[2];
			return da < db ? 1 : da > db ? -1 : newestFirst(a, b);
		});
		for (const a of days.slice(0, keepDays)) keep.add(a.name);
	}
	for (const a of assets.filter((a) => CARD_LIST_NAME.test(a.name)).sort(newestFirst).slice(0, 2)) keep.add(a.name);
	return assets.filter((a) => (CARD_LIST_NAME.test(a.name) || DAY_NAME.test(a.name)) && !keep.has(a.name)).map((a) => a.name);
}

/** The settings an operator can change, checked: a mistake here would reach every installed plugin. */
export function parseSettings(json) {
	const { where, everyDays, off } = json ?? {};
	if (typeof off !== "boolean") throw new Error("settings: off must be true or false");
	if (!Number.isInteger(everyDays) || everyDays < 1 || everyDays > 14) throw new Error("settings: everyDays must be a whole number from 1 to 14");
	if (where !== "release" && where !== "pages" && !(typeof where === "string" && /^https:\/\/[^/?#@]+\.[^/?#@]+(\/[^?#]*)?$/.test(where))) throw new Error('settings: where must be "release", "pages" or a plain https address');
	return { where, everyDays, off };
}
