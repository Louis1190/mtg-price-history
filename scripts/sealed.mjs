#!/usr/bin/env node
// Writes sealed.json, the list of sealed products (lib/sealed.mjs says what it holds), then checks what it wrote.
//
//   node sealed.mjs --out <dir> --work <dir> [--source <dir>] [--report <file>]
//
//   --source   read SetList.json.gz / SetList.json from this folder instead of downloading it (a rehearsal on a file on disk).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { downloadVerified } from "./lib/download.mjs";
import { buildSealed, checkSealed } from "./lib/sealed.mjs";

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].slice(2)] = process.argv[i + 1];
if (!args.out || !args.work) {
	console.error("usage: node sealed.mjs --out <dir> --work <dir> [--source <dir>]");
	process.exit(2);
}
const readJson = (path) => {
	const bytes = readFileSync(path);
	return JSON.parse((path.endsWith(".gz") ? gunzipSync(bytes) : bytes).toString("utf8"));
};

let result;
try {
	mkdirSync(args.work, { recursive: true });
	mkdirSync(args.out, { recursive: true });
	let path = join(args.work, "SetList.json.gz");
	if (args.source) {
		path = ["SetList.json.gz", "SetList.json"].map((n) => join(args.source, n)).find((p) => existsSync(p));
		if (!path) throw new Error(`no SetList file in ${args.source}`);
	} else await downloadVerified("https://mtgjson.com/api/v5/SetList.json.gz", path, { userAgent: "mtg-price-history/1.0 (+https://github.com/Louis1190/mtg-price-history)", log: (t) => console.error(t) });
	const { file, skipped } = buildSealed(readJson(path));
	const problems = checkSealed(file);
	// A refused file is not written: the one published last stays.
	if (!problems.length) writeFileSync(join(args.out, "sealed.json"), JSON.stringify(file));
	result = { ok: !problems.length, asOf: file.asOf, products: file.products.length, withCardKingdomId: file.products.filter((p) => p[4]).length, skipped, bytes: JSON.stringify(file).length, problems };
} catch (e) {
	result = { ok: false, problems: [e.message] };
}
if (args.report) writeFileSync(args.report, JSON.stringify(result, null, 1));
console.log(JSON.stringify(result, null, 1));
process.exit(result.ok ? 0 : 1);
