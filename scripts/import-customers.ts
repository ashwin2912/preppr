/**
 * Seed known customers. Known customers skip the bot's sign-up questions.
 *
 *   pnpm import:customers contacts.vcf [--dry-run]    # the owner's phone contacts export
 *   pnpm import:customers customers.csv [--dry-run]   # phone,name,area,address_note[,notes]
 *
 * Needs DATABASE_URL; a CSV also needs AREAS. Re-importing never blanks
 * existing values, so it's safe to run again after the owner adds contacts.
 */
import { readFileSync } from "node:fs";
import { connectPostgres } from "../src/core/db/client";
import { importCustomers, parseContactsVcf, parseCustomersCsv } from "../src/modules/kitchen/domain/importCustomers";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const dryRun = args.includes("--dry-run");
if (!file) {
  console.error("Usage: pnpm import:customers <contacts.vcf | customers.csv> [--dry-run]");
  process.exit(1);
}
const isVcf = /\.vcf$/i.test(file);
const areas = (process.env.AREAS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
if (!isVcf && !areas.length) {
  console.error("Set AREAS (e.g. AREAS='Journal Square,Newport,Heights')");
  process.exit(1);
}

const text = readFileSync(file, "utf8");
const { rows, report } = isVcf ? parseContactsVcf(text) : parseCustomersCsv(text, areas);
console.log(`Parsed ${rows.length} customers from ${file}`);

if (!dryRun) {
  if (!process.env.DATABASE_URL) {
    console.error("Set DATABASE_URL (or use --dry-run)");
    process.exit(1);
  }
  const db = await connectPostgres(process.env.DATABASE_URL);
  await importCustomers(db, rows, report);
}

console.log(`Inserted: ${report.inserted}  Updated: ${report.updated}${dryRun ? "  (dry run, nothing written)" : ""}`);
if (report.badPhones.length) {
  console.log(`\nSkipped ${report.badPhones.length} rows with invalid phone:`);
  for (const b of report.badPhones) console.log(`  line ${b.row}: "${b.phone}"`);
}
if (report.areaMismatches.length) {
  console.log(`\n${report.areaMismatches.length} rows with an area not in AREAS (left empty; set later with AREA):`);
  for (const a of report.areaMismatches) console.log(`  line ${a.row}: ${a.phone} "${a.area}"`);
}
if (report.duplicates.length) console.log(`\nDuplicate phones (last row wins): ${[...new Set(report.duplicates)].join(", ")}`);
process.exit(0);
