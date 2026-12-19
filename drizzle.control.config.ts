import { defineConfig } from "drizzle-kit";

/** The control database of the multi-business host (src/host). `pnpm db:generate:control` after editing its schema. */
export default defineConfig({
  dialect: "postgresql",
  schema: ["./src/host/schema.ts"],
  out: "./drizzle-control",
  dbCredentials: { url: process.env.CONTROL_DATABASE_URL ?? "" },
});
