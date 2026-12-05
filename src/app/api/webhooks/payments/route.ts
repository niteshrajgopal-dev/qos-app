import { NextResponse } from "next/server";

import { db } from "@/db";
import { readPaymentsEventHeaders } from "@/lib/payments-service/event-signature";
import { PaymentsEventError, processPaymentsServiceEvent } from "@/lib/payments-service/events";

export const dynamic = "force-dynamic";

const MAX_EVENT_BYTES = 32 * 1024;

/** The single signed inbox for every QOS store's Payments events. */
export async function POST(request: Request) {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return NextResponse.json({ error: "Unsupported media type." }, { status: 415 });
  }

  const rawBody = Buffer.from(await request.arrayBuffer());
  if (rawBody.byteLength > MAX_EVENT_BYTES) {
    return NextResponse.json({ error: "Payload too large." }, { status: 413 });
  }

  try {
    const result = await processPaymentsServiceEvent(db, {
      rawBody,
      headers: readPaymentsEventHeaders(request.headers),
    });

    return NextResponse.json(
      { received: true, outcome: result.outcome },
      { status: result.outcome === "queued" ? 202 : 200 },
    );
  } catch (error) {
    if (error instanceof PaymentsEventError) {
      return NextResponse.json({ error: error.message }, { status: error.statusCode });
    }

    return NextResponse.json({ error: "Payments event could not be recorded." }, { status: 503 });
  }
}
