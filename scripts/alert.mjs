#!/usr/bin/env node
// The end of the workflow's "Record the day": says what the run has to tell (lib/alerts.mjs), keeps it in status.json and hands it to the workflow as `alert=`
// (empty when there is nothing).
//
//   node alert.mjs --report <daily.mjs's report> --status status.json [--today YYYY-MM-DD]
//
// The outcomes of the tolerated steps come from the environment (MOVERS_OUTCOME, MP_OUTCOME, SETS_OUTCOME, SEALED_OUTCOME, SUMMARY_OUTCOME, TIDY_OUTCOME).

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { alertsFor } from "./lib/alerts.mjs";

const arg = (name) => {
	const at = process.argv.indexOf(`--${name}`);
	return at > 0 ? process.argv[at + 1] : undefined;
};
if (!arg("report") || !arg("status")) {
	console.error("usage: node alert.mjs --report <file> --status <file> [--today YYYY-MM-DD]");
	process.exit(2);
}

const report = JSON.parse(readFileSync(arg("report"), "utf8"));
const status = JSON.parse(readFileSync(arg("status"), "utf8"));
const at = new Date().toISOString();
const today = arg("today") ?? at.slice(0, 10);
const outcomes = {
	movers: process.env.MOVERS_OUTCOME,
	mp: process.env.MP_OUTCOME,
	sets: process.env.SETS_OUTCOME,
	sealed: process.env.SEALED_OUTCOME,
	summary: process.env.SUMMARY_OUTCOME,
	tidy: process.env.TIDY_OUTCOME,
};
const { reasons, staleToldOn } = alertsFor({ report, outcomes, today, staleToldOn: status.staleToldOn });
if (reasons.length) {
	status.lastAlert = { at, reasons };
	if (staleToldOn) status.staleToldOn = staleToldOn;
	writeFileSync(arg("status"), JSON.stringify(status, null, 1) + "\n");
}
const line = reasons.join("; ");
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `alert=${line}\n`);
console.log(line || "nothing to tell");
