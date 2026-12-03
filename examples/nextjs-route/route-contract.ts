import type { LanguageModel } from "ai";
import type { NextRequest } from "next/server";
import { createGeneratePOST } from "./app/api/generate/route.js";
export type RouteCompileContract = { request: NextRequest; model: LanguageModel; handler: ReturnType<typeof createGeneratePOST> };
