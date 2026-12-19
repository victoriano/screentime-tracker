import { connection } from "next/server";
import { extensionHealth } from "@/lib/health";

// Local only (the hosted build skips route.ts): extension heartbeat per open Chrome profile.
export async function GET() {
  await connection();
  return Response.json(await extensionHealth());
}
