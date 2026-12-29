import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { HubSpotError } from "./hubspot";
import { GuardrailError, PORTAL_KEYS, PORTALS } from "./portals";
import { ASSOC_TYPES, GET_ASSOC_TYPES, READ_TYPES, Service, TASK_STATUSES, TASK_TYPES, WRITE_TYPES } from "./service";

const portalList = PORTALS.map((p) => `"${p.key}" = ${p.label}`).join("; ");

const portal = z
  .enum(PORTAL_KEYS)
  .describe(`Which HubSpot portal to use. Required, no default. ${portalList}. If unsure which portal the user means, ASK before calling.`);
const confirmPortal = z
  .string()
  .describe("Must repeat the exact `portal` value. A deliberate second confirmation that this write belongs in that portal.");
const recordId = z.string().regex(/^\d+$/).describe("HubSpot record ID (numeric).");
const defaultOwners = PORTALS.filter((p) => p.defaultOwnerId).map((p) => p.key).join(", ");
const ownerId = z.string().regex(/^\d+$/).describe("HubSpot owner ID (numeric) from list_owners in the SAME portal. This is not a user ID.");
const propertyMap = z.record(z.string(), z.string()).describe('HubSpot property internal names to string values, e.g. {"email":"a@b.com","firstname":"Ann"}.');

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };

async function run(fn: () => Promise<unknown>): Promise<Result> {
  try {
    const out: any = await fn();
    const tag = out && typeof out === "object" && "tag" in out ? `${out.tag}\n` : "";
    if (tag) delete out.tag;
    return { content: [{ type: "text", text: `${tag}${JSON.stringify(out, null, 2)}` }] };
  } catch (e) {
    const msg = e instanceof GuardrailError || e instanceof HubSpotError ? e.message : `Unexpected error: ${(e as Error).message}`;
    if (!(e instanceof GuardrailError)) console.error(e);
    return { isError: true, content: [{ type: "text", text: msg }] };
  }
}

const userOf = (ctx: any) => ({ user: ctx?.http?.authInfo?.extra?.user as string | undefined });

export function registerTools(server: McpServer, svc: Service) {
  // ─── reads ──────────────────────────────────────────────────────────────
  server.registerTool(
    "list_portals",
    {
      title: "List HubSpot portals",
      description: "List every configured HubSpot portal with its Hub ID, health (token valid and matches the expected portal), write permission and blocked domains.",
      inputSchema: z.object({}),
      annotations: READ,
    },
    async () => run(() => svc.listPortals().then((portals) => ({ portals }))),
  );

  server.registerTool(
    "search_records",
    {
      title: "Search records",
      description:
        "Search contacts, companies, deals, tickets, tasks, calls or meetings in ONE portal by free text and/or property filters. Use list_properties to find exact property names. Calls and meetings are read-only; filter them on hs_timestamp, hs_createdate or hs_meeting_start_time (epoch ms or ISO). " +
        "To find a record's open tasks (e.g. to avoid duplicates), search tasks with filters associations.contact (or .company, .deal, .ticket) EQ the record ID and hs_task_status NEQ COMPLETED.",
      inputSchema: z.object({
        portal,
        objectType: z.enum(READ_TYPES),
        query: z.string().max(200).optional().describe("Free-text search over the object's default searchable fields."),
        filters: z
          .array(
            z.object({
              property: z.string(),
              operator: z.enum(["EQ", "NEQ", "LT", "LTE", "GT", "GTE", "BETWEEN", "IN", "NOT_IN", "HAS_PROPERTY", "NOT_HAS_PROPERTY", "CONTAINS_TOKEN", "NOT_CONTAINS_TOKEN"]),
              value: z.string().optional(),
              highValue: z.string().optional().describe("Upper bound for BETWEEN."),
              values: z.array(z.string()).optional().describe("For IN / NOT_IN."),
            }),
          )
          .max(6)
          .optional()
          .describe("All filters are ANDed."),
        properties: z.array(z.string()).optional().describe("Properties to return; sensible defaults if omitted."),
        sortBy: z.string().optional(),
        sortDirection: z.enum(["ASCENDING", "DESCENDING"]).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        after: z.string().optional().describe("Paging cursor from a previous call's nextAfter."),
      }),
      annotations: READ,
    },
    async (a) => run(() => svc.search(a.portal, a.objectType, a)),
  );

  server.registerTool(
    "get_record",
    {
      title: "Get record",
      description:
        "Get one record from ONE portal, with chosen properties and associated record IDs (e.g. a contact's calls and meetings, or a call's contacts).",
      inputSchema: z.object({
        portal,
        objectType: z.enum(READ_TYPES),
        id: recordId,
        properties: z.array(z.string()).optional(),
        associations: z.array(z.enum(GET_ASSOC_TYPES)).optional(),
      }),
      annotations: READ,
    },
    async (a) => run(() => svc.getRecord(a.portal, a.objectType, a.id, a.properties, a.associations)),
  );

  server.registerTool(
    "list_properties",
    {
      title: "List properties",
      description:
        "List property definitions (internal name, label, type, allowed values) for an object type in ONE portal. When option labels differ from values (e.g. hs_call_disposition), optionLabels maps value → label.",
      inputSchema: z.object({ portal, objectType: z.enum(READ_TYPES), nameContains: z.string().optional().describe("Filter by name/label substring.") }),
      annotations: READ,
    },
    async (a) => run(() => svc.listProperties(a.portal, a.objectType, a.nameContains)),
  );

  server.registerTool(
    "list_owners",
    {
      title: "List owners",
      description: "List the people that tasks and records can be assigned to in ONE portal, with their owner IDs, plus the portal's default owner if it has one.",
      inputSchema: z.object({ portal }),
      annotations: READ,
    },
    async (a) => run(() => svc.listOwners(a.portal)),
  );

  server.registerTool(
    "list_pipelines",
    {
      title: "List pipelines",
      description: "List deal or ticket pipelines and their stage IDs in ONE portal.",
      inputSchema: z.object({ portal, objectType: z.enum(["deals", "tickets"]) }),
      annotations: READ,
    },
    async (a) => run(() => svc.listPipelines(a.portal, a.objectType)),
  );

  server.registerTool(
    "get_notes",
    {
      title: "Get notes",
      description: "Read the notes attached to a record in ONE portal, newest first.",
      inputSchema: z.object({ portal, objectType: z.enum(ASSOC_TYPES), id: recordId, limit: z.number().int().min(1).max(100).optional() }),
      annotations: READ,
    },
    async (a) => run(() => svc.getNotes(a.portal, a.objectType, a.id, a.limit)),
  );

  server.registerTool(
    "find_across_portals",
    {
      title: "Find across all portals",
      description: "READ-ONLY lookup of a contact email, company domain or company name in EVERY portal at once. Use it to answer 'which business does this person/company belong to?' before writing anything.",
      inputSchema: z.object({
        email: z.string().optional(),
        domain: z.string().optional(),
        companyName: z.string().optional(),
      }),
      annotations: READ,
    },
    async (a) => run(() => svc.findAcrossPortals(a)),
  );

  // ─── writes ─────────────────────────────────────────────────────────────
  server.registerTool(
    "create_record",
    {
      title: "Create record (find-or-create)",
      description:
        "Create a contact, company, deal or ticket in ONE portal. Contacts are matched by email and companies by domain: if one exists it is returned UNCHANGED (never overwritten). " +
        `In portals with a default owner (${defaultOwners}), a new record goes to that owner unless hubspot_owner_id is given. Requires confirm_portal.`,
      inputSchema: z.object({ portal, confirm_portal: confirmPortal, objectType: z.enum(WRITE_TYPES), properties: propertyMap }),
      annotations: WRITE,
    },
    async (a, ctx) => run(() => svc.createRecord(a.portal, a.confirm_portal, a.objectType, a.properties, userOf(ctx))),
  );

  server.registerTool(
    "update_record",
    {
      title: "Update record",
      description: "Change only the named properties on one record in ONE portal. Returns before/after values. Requires confirm_portal.",
      inputSchema: z.object({ portal, confirm_portal: confirmPortal, objectType: z.enum(WRITE_TYPES), id: recordId, properties: propertyMap }),
      annotations: WRITE,
    },
    async (a, ctx) => run(() => svc.updateRecord(a.portal, a.confirm_portal, a.objectType, a.id, a.properties, userOf(ctx))),
  );

  server.registerTool(
    "create_note",
    {
      title: "Create note",
      description: "Attach a note to a record in ONE portal. Requires confirm_portal.",
      inputSchema: z.object({ portal, confirm_portal: confirmPortal, objectType: z.enum(ASSOC_TYPES), id: recordId, body: z.string().min(1).max(60000) }),
      annotations: WRITE,
    },
    async (a, ctx) => run(() => svc.createNote(a.portal, a.confirm_portal, a.objectType, a.id, a.body, userOf(ctx))),
  );

  server.registerTool(
    "create_task",
    {
      title: "Create task",
      description:
        "Create a follow-up task (optionally with a type, an owner and links to one or more records) in ONE portal. " +
        `Without ownerId the task is unassigned, except in portals with a default owner (${defaultOwners}), where it goes to that owner. Requires confirm_portal.`,
      inputSchema: z.object({
        portal,
        confirm_portal: confirmPortal,
        subject: z.string().min(1).max(500),
        body: z.string().max(60000).optional(),
        dueDate: z
          .string()
          .describe("ISO timestamp with a UTC offset, e.g. 2027-01-04T10:00:00-05:00; the time of day is kept. A bare YYYY-MM-DD means midnight UTC, which is the evening before in US time zones."),
        priority: z.enum(["LOW", "MEDIUM", "HIGH"]).optional(),
        taskType: z.enum(TASK_TYPES).optional().describe("Default TODO."),
        ownerId: ownerId.optional(),
        relatedType: z.enum(ASSOC_TYPES).optional().describe("One linked record. Use `related` for more than one."),
        relatedId: recordId.optional(),
        related: z
          .array(z.object({ type: z.enum(ASSOC_TYPES), id: recordId }))
          .max(10)
          .optional()
          .describe('Records to link, e.g. [{"type":"deals","id":"123"},{"type":"contacts","id":"456"}]. All are checked before the task is created.'),
      }),
      annotations: WRITE,
    },
    async (a, ctx) => run(() => svc.createTask(a.portal, a.confirm_portal, a, userOf(ctx))),
  );

  server.registerTool(
    "update_task",
    {
      title: "Update task",
      description:
        "Change a task's subject, notes, due date, status (e.g. COMPLETED), priority or owner in ONE portal. Only the fields given change; returns before/after values. Requires confirm_portal.",
      inputSchema: z.object({
        portal,
        confirm_portal: confirmPortal,
        id: recordId.describe("Task ID (from search_records with objectType tasks)."),
        subject: z.string().max(500).optional(),
        body: z.string().max(60000).optional(),
        dueDate: z.string().optional().describe("YYYY-MM-DD or ISO timestamp."),
        status: z.enum(TASK_STATUSES).optional(),
        priority: z.enum(["LOW", "MEDIUM", "HIGH"]).optional(),
        ownerId: ownerId.optional(),
      }),
      annotations: WRITE,
    },
    async (a, ctx) => run(() => svc.updateTask(a.portal, a.confirm_portal, a.id, a, userOf(ctx))),
  );

  server.registerTool(
    "add_property_options",
    {
      title: "Add dropdown options to properties",
      description:
        "Add options to one or more dropdown, multiple checkbox or radio properties in ONE portal. Append-only: never removes, renames or reorders existing options, and skips values that are already there. All properties are checked before any is changed. Needs the crm.schemas.<object>.write scope on that portal's app. Requires confirm_portal.",
      inputSchema: z.object({
        portal,
        confirm_portal: confirmPortal,
        objectType: z.enum(WRITE_TYPES),
        properties: z.array(z.string().min(1)).min(1).max(10).describe("Internal property names, e.g. [\"sqg_first_resource\"]."),
        options: z
          .array(z.object({ label: z.string().min(1).max(200), value: z.string().min(1).max(100), description: z.string().max(500).optional() }))
          .min(1)
          .max(25),
      }),
      annotations: WRITE,
    },
    async (a, ctx) => run(() => svc.addPropertyOptions(a.portal, a.confirm_portal, a.objectType, a.properties, a.options, userOf(ctx))),
  );

  server.registerTool(
    "associate",
    {
      title: "Associate records",
      description: "Link two records that are both in the SAME portal (default association type). Requires confirm_portal.",
      inputSchema: z.object({
        portal,
        confirm_portal: confirmPortal,
        fromType: z.enum(ASSOC_TYPES),
        fromId: recordId,
        toType: z.enum(ASSOC_TYPES),
        toId: recordId,
      }),
      annotations: WRITE,
    },
    async (a, ctx) => run(() => svc.associate(a.portal, a.confirm_portal, a.fromType, a.fromId, a.toType, a.toId, userOf(ctx))),
  );
}
