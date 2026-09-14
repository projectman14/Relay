import { and, eq, isNull, or } from 'drizzle-orm';

import type { RelayDb } from '../client.js';
import { destinations } from '../schema.js';

export type DestinationRow = typeof destinations.$inferSelect;

/**
 * Lists the destinations an event from this source should be delivered to
 * — the MVP routing rule (docs/04-DELIVERY-ENGINE.md / task instructions
 * "Destination routing": "source → configured destinations", no rules
 * DSL). A destination is included when it belongs to the source's project
 * and either has no `source_id` scoping (receives from any source in the
 * project — docs/03-DATA-MODEL.md "destinations" clarification) or is
 * scoped to this exact source. Disabled destinations (`disabled_at` set)
 * are excluded — nothing should route new deliveries to them.
 */
export async function listActiveDestinationsForSource(
  db: RelayDb,
  input: { projectId: string; sourceId: string },
): Promise<DestinationRow[]> {
  return db
    .select()
    .from(destinations)
    .where(
      and(
        eq(destinations.projectId, input.projectId),
        or(isNull(destinations.sourceId), eq(destinations.sourceId, input.sourceId)),
        isNull(destinations.disabledAt),
      ),
    );
}
