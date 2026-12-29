// The list of sealed products (boxes, boosters, bundles...), written as sealed.json from MTGJSON's SetList.json (MIT licence). It holds no price:
// a reader takes prices from Card Kingdom itself, which knows each product by its `cardKingdomId`.
//
//   sealed.json  { "v": 1, "asOf": "2026-12-28", "sets": { "<code>": "<name>" }, "products": [[uuid, code, name, kind, cardKingdomId|0], ...] }

export const KINDS = ["pack", "box", "bundle", "deck", "lair", "prerelease", "other"];
/** Gate: 4 457 products on 2026-12-28; a truncated or reshaped file is refused, a normal day never is. */
export const MIN_PRODUCTS = 3000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE = /^[a-z0-9]{2,8}$/;
const isText = (t) => typeof t === "string" && t.trim().length > 0 && t.length <= 200;

/** Which shape draws a product. A case is "other": it has no shape of its own. */
export function kindOf(code, product) {
	const { category, subtype } = product;
	// a case, or a lot of several products ("Set of 5"), is not the thing it holds
	if (String(category).includes("case") || category === "subset" || category === "multiple_decks") return "other";
	if (category === "booster_pack") return "pack";
	if (subtype === "prerelease_kit") return "prerelease";
	// Secret Lair's drops and their bundles; its Commander decks are decks
	if (code === "sld" && category === "box_set") return "lair";
	if (category === "booster_box") return "box";
	if (category === "bundle") return "bundle";
	if (category === "deck") return "deck";
	return "other";
}

/** MTGJSON's parsed SetList.json -> the file to publish. Throws when it does not look like a SetList at all. */
export function buildSealed(setList) {
	const asOf = setList?.meta?.date;
	if (typeof asOf !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new Error("SetList has no meta.date");
	if (!Array.isArray(setList.data)) throw new Error("SetList has no data list");
	const sets = [];
	const products = [];
	const seen = new Set();
	let skipped = 0;
	for (const set of setList.data) {
		if (set?.isOnlineOnly) continue;
		const code = typeof set?.code === "string" ? set.code.toLowerCase() : "";
		let kept = 0;
		for (const p of set?.sealedProduct ?? []) {
			if (!CODE.test(code) || !isText(set.name) || !isText(p?.name) || !UUID.test(p.uuid) || seen.has(p.uuid)) {
				skipped++;
				continue;
			}
			seen.add(p.uuid);
			const ck = Number(p.identifiers?.cardKingdomId);
			products.push([p.uuid, code, p.name, kindOf(code, p), Number.isSafeInteger(ck) && ck > 0 ? ck : 0]);
			kept++;
		}
		if (kept) sets.push([code, set.name]);
	}
	const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
	sets.sort((a, b) => order(a[0], b[0]));
	products.sort((a, b) => order(a[1], b[1]) || order(a[2], b[2]) || order(a[0], b[0]));
	return { file: { v: 1, asOf, sets: Object.fromEntries(sets), products }, skipped };
}

/** What is wrong with a file about to be published; an empty list = nothing. */
export function checkSealed(file) {
	if (file?.v !== 1) return ["the format version is not 1"];
	if (typeof file.asOf !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(file.asOf)) return ["asOf is not a day"];
	if (!file.sets || !Array.isArray(file.products)) return ["there are no sets or no products"];
	const problems = [];
	for (const row of file.products) {
		const [uuid, code, name, kind, ck] = Array.isArray(row) ? row : [];
		if (row?.length !== 5 || !UUID.test(uuid) || !isText(file.sets[code]) || !isText(name) || !KINDS.includes(kind) || !Number.isSafeInteger(ck) || ck < 0)
			problems.push(`bad product ${JSON.stringify(row)}`);
	}
	if (file.products.length < MIN_PRODUCTS) problems.push(`only ${file.products.length} products (expected at least ${MIN_PRODUCTS})`);
	return problems.slice(0, 10);
}
