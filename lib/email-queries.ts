import {sql} from "drizzle-orm";
import {schema} from "./db";

/** Unresolved attempts remain protected even when moved to drafts or hidden by deletion. */
export const hasDeliveryAttempt = () => sql`(${schema.emails.status} in ('sent','sending','unknown') or ${schema.emails.deliveryIssue} in ('unknown','failed'))`;
