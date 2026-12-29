// What a run that ends well still has to tell the repository's owner. A run that FAILS already makes GitHub send its notice; what stays silent otherwise is a
// tolerated step that failed, a day missing from the history, and prices that stop arriving. The workflow turns a non-empty answer into a failed job of its own
// (`alert`), which is what makes GitHub send that notice.

/** Prices this many days old are told about: the age from which the plugin itself warns its users. */
export const STALE_DAYS = 3;
/** Missing days named one by one before "and N more". */
const NAMED_DAYS = 5;
const DAY_MS = 86400000;

const STEPS = {
	movers: "the market movers failed",
	mp: "the Mana Pool files for phones failed",
	sets: "the set sizes failed",
	sealed: "the list of sealed products failed",
	summary: "the price summary failed (the plugin's 7-day figures disappear after about three days)",
	tidy: "the tidy of the price summary release failed",
};

const dayNumber = (iso) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / DAY_MS);
const isoOf = (day) => new Date(day * DAY_MS).toISOString().slice(0, 10);

/** The days strictly between the state's and the one just built. */
export function missingDays(previousAsOf, asOf) {
	const out = [];
	for (let day = dayNumber(previousAsOf) + 1; day < dayNumber(asOf); day++) out.push(isoOf(day));
	return out;
}

/**
 * `report` is daily.mjs's, `outcomes` those of the tolerated steps ("success", "failure" or "skipped"), `today` the UTC date of the run and `staleToldOn` the
 * date on which old prices were last told: they are told once a day, not by each of the day's passes. The other reasons can only come up once.
 */
export function alertsFor({ report, outcomes, today, staleToldOn }) {
	const reasons = Object.entries(STEPS)
		.filter(([step]) => outcomes[step] === "failure")
		.map(([, text]) => text);
	if (!report.skipped && report.previousAsOf && report.asOf) {
		const missing = missingDays(report.previousAsOf, report.asOf);
		if (missing.length) {
			const more = missing.length > NAMED_DAYS ? ` and ${missing.length - NAMED_DAYS} more` : "";
			reasons.push(`missing from the history: ${missing.slice(0, NAMED_DAYS).join(", ")}${more}`);
		}
	}
	const age = report.asOf ? dayNumber(today) - dayNumber(report.asOf) : 0;
	if (age >= STALE_DAYS && staleToldOn !== today) {
		reasons.push(`no new prices for ${age} days (the newest are of ${report.asOf})`);
		return { reasons, staleToldOn: today };
	}
	return { reasons, staleToldOn };
}
