import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: ["./src/core/db/schema.ts", "./src/modules/kitchen/schema.ts", "./src/modules/ops/schema.ts", "./src/modules/brain/schema.ts", "./src/modules/team/schema.ts"],
  out: "./drizzle",
  dbCredentials: { url: process.env.DATABASE_URL ?? "" },
});
