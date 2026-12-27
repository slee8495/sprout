import { NextResponse } from "next/server";
import { getUserById } from "@/db/queries";
import { verifyAutoPostToken } from "./autoPostToken";

// Shared guard for /api/auto-post/*: token → user, and only editors/owners (viewers can't post).
export async function authorizeAutoPost(request: Request) {
  const userId = verifyAutoPostToken(request.headers.get("authorization"));
  if (!userId) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  const user = await getUserById(userId);
  if (!user) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  if (user.role === "viewer") {
    return { error: NextResponse.json({ error: "View-only members can't post" }, { status: 403 }) };
  }
  return { user };
}
