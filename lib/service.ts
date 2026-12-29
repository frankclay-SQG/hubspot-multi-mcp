/**
 * Business logic behind the MCP tools. Every call names a portal; every
 * write passes the guardrails in guardrails.ts. Kept free of MCP types so it
 * can be unit-tested against a mocked fetch.
 */
import { audit } from "./audit";
import { assertConfirmed, assertNotBlocked, assertRecordId, assertWritable } from "./guardrails";
import { HubSpotClient, HubSpotError, type Fetch } from "./hubspot";
import { allPortals, getPortal, GuardrailError, portalTag, type ResolvedPortal } from "./portals";

/** Calls and meetings are READ-ONLY here: they are deliberately absent from WRITE_TYPES and ASSOC_TYPES. */
export const READ_TYPES = ["contacts", "companies", "deals", "tickets", "tasks", "calls", "meetings"] as const;
export const WRITE_TYPES = ["contacts", "companies", "deals", "tickets"] as const;
export const ASSOC_TYPES = ["contacts", "companies", "deals", "tickets"] as const;
/** What get_record can return associated IDs for. */
export const GET_ASSOC_TYPES = ["contacts", "companies", "deals", "tickets", "notes", "tasks", "calls", "meetings"] as const;
export type ReadType = (typeof READ_TYPES)[number];
export type WriteType = (typeof WRITE_TYPES)[number];
export type AssocType = (typeof ASSOC_TYPES)[number];

const OBJECT_TYPE_IDS: Record<string, string> = {
  contacts: "0-1",
  companies: "0-2",
  deals: "0-3",
  tickets: "0-5",
};

const DEFAULT_PROPS: Record<ReadType, string[]> = {
  contacts: ["firstname", "lastname", "email", "phone", "company", "jobtitle", "lifecyclestage", "hs_lead_status", "createdate", "lastmodifieddate"],
  companies: ["name", "domain", "phone", "city", "state", "industry", "lifecyclestage", "createdate"],
  deals: ["dealname", "amount", "dealstage", "pipeline", "closedate", "hubspot_owner_id", "createdate"],
  tickets: ["subject", "content", "hs_pipeline", "hs_pipeline_stage", "hs_ticket_priority", "createdate"],
  tasks: ["hs_task_subject", "hs_task_body", "hs_task_status", "hs_task_priority", "hs_timestamp", "hubspot_owner_id"],
  calls: [
    "hs_call_title", "hs_call_disposition", "hs_call_body", "hs_timestamp", "hs_createdate", "hs_call_direction",
    "hs_call_status", "hs_call_duration", "hs_call_to_number", "hs_call_from_number", "hs_call_recording_url", "hubspot_owner_id",
  ],
  meetings: [
    "hs_meeting_title", "hs_meeting_start_time", "hs_meeting_end_time", "hs_meeting_outcome", "hs_meeting_source",
    "hs_meeting_location", "hs_meeting_body", "hs_timestamp", "hs_createdate", "hubspot_owner_id",
  ],
};

/** Property used to find-or-create, and to read the domain-bearing value for the blocklist. */
const IDENTITY_PROP: Partial<Record<string, string>> = { contacts: "email", companies: "domain" };

const VERIFY_TTL_MS = 10 * 60 * 1000;

export const TASK_STATUSES = ["NOT_STARTED", "IN_PROGRESS", "WAITING", "COMPLETED", "DEFERRED"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const TASK_TYPES = ["CALL", "EMAIL", "TODO"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export interface OptionInput {
  label: string;
  value: string;
  description?: string;
}

interface VerifyState {
  ok: boolean;
  checkedAt: number;
  tokenFingerprint: string;
  actualPortalId?: string;
  uiDomain?: string;
  accountType?: string;
  problem?: string;
}

export interface Ctx {
  user?: string;
}

export interface Filter {
  property: string;
  operator: string;
  value?: string;
  highValue?: string;
  values?: string[];
}

function fingerprint(token: string) {
  return `${token.length}:${token.slice(-6)}`;
}

export class Service {
  private verified = new Map<string, VerifyState>();

  constructor(
    private fetchImpl: Fetch = fetch,
    private now: () => number = Date.now,
  ) {}

  // ─── portal access ─────────────────────────────────────────────────────────

  /** Checks the token really belongs to the configured Hub ID (cached 10 min). */
  async verify(p: ResolvedPortal, force = false): Promise<VerifyState> {
    if (!p.token) {
      return { ok: false, checkedAt: this.now(), tokenFingerprint: "", problem: `No access token configured (${p.tokenEnv}).` };
    }
    const fp = fingerprint(p.token);
    const cached = this.verified.get(p.key);
    if (!force && cached && cached.tokenFingerprint === fp && this.now() - cached.checkedAt < VERIFY_TTL_MS) return cached;

    let state: VerifyState;
    try {
      const d = await new HubSpotClient(p.token, this.fetchImpl).accountDetails();
      const actual = String(d.portalId);
      const base = { checkedAt: this.now(), tokenFingerprint: fp, actualPortalId: actual, uiDomain: d.uiDomain, accountType: d.accountType };
      if (!p.expectedPortalId) {
        state = { ...base, ok: false, problem: `Expected Hub ID not set. This token belongs to Hub ID ${actual}; set ${p.portalIdEnv}=${actual} to enable this portal.` };
      } else if (actual !== p.expectedPortalId) {
        state = { ...base, ok: false, problem: `Token/portal MISMATCH: ${p.tokenEnv} belongs to Hub ID ${actual}, but "${p.key}" expects ${p.expectedPortalId}. Portal disabled until fixed.` };
      } else {
        state = { ...base, ok: true };
      }
    } catch (e) {
      const msg = e instanceof HubSpotError && e.status === 401 ? "Token rejected by HubSpot (expired or revoked)." : `Could not verify token: ${(e as Error).message}`;
      state = { ok: false, checkedAt: this.now(), tokenFingerprint: fp, problem: msg };
    }
    this.verified.set(p.key, state);
    return state;
  }

  private async open(key: string) {
    const p = getPortal(key);
    const v = await this.verify(p);
    if (!v.ok) throw new GuardrailError(`${portalTag(p)} unavailable: ${v.problem}`);
    return { p, v, hs: new HubSpotClient(p.token!, this.fetchImpl) };
  }

  private recordUrl(v: VerifyState, objectType: string, id: string) {
    const typeId = OBJECT_TYPE_IDS[objectType];
    if (!typeId || !v.actualPortalId) return undefined;
    return `https://${v.uiDomain || "app.hubspot.com"}/contacts/${v.actualPortalId}/record/${typeId}/${id}`;
  }

  private shape(v: VerifyState, objectType: string, r: any) {
    return { id: String(r.id), url: this.recordUrl(v, objectType, String(r.id)), properties: r.properties, ...(r.associations ? { associations: r.associations } : {}) };
  }

  /** Loads a record that must exist in THIS portal; refuses otherwise (cross-portal guard). */
  private async requireRecord(hs: HubSpotClient, p: ResolvedPortal, objectType: string, id: string, props: string[] = []) {
    assertRecordId(id);
    const r = await hs.get(objectType, id, props);
    if (!r) {
      throw new GuardrailError(
        `No ${objectType} record ${id} exists in ${portalTag(p)}. It may belong to a different portal; cross-portal writes are not allowed.`,
      );
    }
    return r;
  }

  /** Blocklist check for an existing contact/company (by its email/domain). */
  private async assertRecordNotBlocked(hs: HubSpotClient, p: ResolvedPortal, objectType: string, id: string) {
    const prop = IDENTITY_PROP[objectType];
    const r = await this.requireRecord(hs, p, objectType, id, prop ? [prop, "website"] : []);
    if (prop) assertNotBlocked(p, [r.properties?.[prop], r.properties?.website]);
    return r;
  }

  private async write<T>(key: string, confirm: string | undefined, tool: string, ctx: Ctx, fn: (o: { p: ResolvedPortal; v: VerifyState; hs: HubSpotClient }) => Promise<T & { recordId?: string; objectType?: string }>) {
    try {
      assertConfirmed(key, confirm);
      const o = await this.open(key);
      assertWritable(o.p);
      const out = await fn(o);
      audit({ portal: key, tool, objectType: out.objectType, recordId: out.recordId, outcome: "ok", user: ctx.user });
      return { tag: portalTag(o.p), ...out };
    } catch (e) {
      audit({ portal: key, tool, outcome: e instanceof GuardrailError ? "refused" : "error", detail: (e as Error).message.slice(0, 200), user: ctx.user });
      throw e;
    }
  }

  // ─── reads ─────────────────────────────────────────────────────────────────

  async listPortals() {
    const out = [];
    for (const p of allPortals()) {
      const v = await this.verify(p, true);
      out.push({
        portal: p.key,
        label: p.label,
        hubId: v.actualPortalId ?? p.expectedPortalId ?? null,
        status: v.ok ? "ok" : "unavailable",
        problem: v.problem,
        accountType: v.accountType,
        writesAllowed: p.writesAllowed,
        blockedDomains: p.blockedDomains,
      });
    }
    return out;
  }

  async search(key: string, objectType: ReadType, opts: { query?: string; filters?: Filter[]; properties?: string[]; limit?: number; after?: string; sortBy?: string; sortDirection?: "ASCENDING" | "DESCENDING" }) {
    const { p, v, hs } = await this.open(key);
    const body: any = {
      limit: Math.min(Math.max(opts.limit ?? 20, 1), 100),
      properties: opts.properties?.length ? opts.properties : DEFAULT_PROPS[objectType],
    };
    if (opts.query) body.query = opts.query;
    if (opts.filters?.length) body.filterGroups = [{ filters: opts.filters.map((f) => ({ propertyName: f.property, operator: f.operator, value: f.value, highValue: f.highValue, values: f.values })) }];
    if (opts.after) body.after = opts.after;
    if (opts.sortBy) body.sorts = [{ propertyName: opts.sortBy, direction: opts.sortDirection ?? "DESCENDING" }];
    const r = await hs.search(objectType, body);
    return { tag: portalTag(p), total: r.total, results: r.results.map((x) => this.shape(v, objectType, x)), nextAfter: r.paging?.next?.after };
  }

  async getRecord(key: string, objectType: ReadType, id: string, properties?: string[], associations?: string[]) {
    assertRecordId(id);
    const { p, v, hs } = await this.open(key);
    const r = await hs.get(objectType, id, properties?.length ? properties : DEFAULT_PROPS[objectType], associations ?? []);
    if (!r) return { tag: portalTag(p), found: false, message: `No ${objectType} record ${id} in this portal.` };
    return { tag: portalTag(p), found: true, record: this.shape(v, objectType, r) };
  }

  async listProperties(key: string, objectType: ReadType, nameContains?: string) {
    const { p, hs } = await this.open(key);
    const r = await hs.properties(objectType);
    const needle = nameContains?.toLowerCase();
    const filtered = r.results.filter((x) => !needle || x.name.toLowerCase().includes(needle) || String(x.label).toLowerCase().includes(needle));
    // hs_call_disposition has no options on its definition; HubSpot keeps call outcomes in a separate list.
    let dispositionNote: string | undefined;
    const disp = objectType === "calls" ? filtered.find((x) => x.name === "hs_call_disposition" && !x.options?.length) : undefined;
    if (disp) {
      try {
        const list = await hs.callDispositions();
        disp.options = (list ?? []).filter((d) => !d.deleted).map((d) => ({ value: d.id, label: d.label }));
      } catch (e) {
        dispositionNote = `Could not load call outcome labels: ${(e as Error).message}`;
      }
    }
    const props = filtered
      .map((x) => {
        const opts: any[] = x.options ?? [];
        // optionLabels only when a label differs from its value (e.g. call disposition GUIDs → "Connected").
        const labelled = opts.some((o) => o.label !== undefined && o.label !== o.value);
        return {
          name: x.name,
          label: x.label,
          type: x.type,
          fieldType: x.fieldType,
          options: opts.length ? opts.map((o) => o.value) : undefined,
          ...(labelled ? { optionLabels: Object.fromEntries(opts.map((o) => [o.value, o.label])) } : {}),
        };
      });
    return { tag: portalTag(p), count: props.length, properties: props, ...(dispositionNote ? { note: dispositionNote } : {}) };
  }

  /** People records and tasks can be assigned to, and the portal's default owner if it has one. */
  async listOwners(key: string) {
    const { p, hs } = await this.open(key);
    const owners: any[] = [];
    let after: string | undefined;
    do {
      const r = await hs.owners(after);
      owners.push(...r.results);
      after = r.paging?.next?.after;
    } while (after);
    return {
      tag: portalTag(p),
      defaultOwnerId: p.defaultOwnerId ?? null,
      owners: owners.map((o) => ({ ownerId: String(o.id), name: [o.firstName, o.lastName].filter(Boolean).join(" "), email: o.email })),
    };
  }

  async listPipelines(key: string, objectType: "deals" | "tickets") {
    const { p, hs } = await this.open(key);
    const r = await hs.pipelines(objectType);
    return {
      tag: portalTag(p),
      pipelines: r.results.map((pl) => ({ id: pl.id, label: pl.label, stages: pl.stages?.map((s: any) => ({ id: s.id, label: s.label })) })),
    };
  }

  async getNotes(key: string, objectType: AssocType, id: string, limit = 20) {
    assertRecordId(id);
    const { p, hs } = await this.open(key);
    const assoc = await hs.listAssociations(objectType, id, "notes");
    const ids = assoc.results.map((a) => String(a.toObjectId)).slice(0, Math.min(limit, 100));
    if (!ids.length) return { tag: portalTag(p), notes: [] };
    const r = await hs.batchRead("notes", ids, ["hs_note_body", "hs_timestamp"]);
    const notes = r.results
      .map((n) => ({ id: String(n.id), timestamp: n.properties?.hs_timestamp, body: n.properties?.hs_note_body }))
      .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
    return { tag: portalTag(p), notes };
  }

  /** Read-only lookup of one email or company domain/name across every available portal. */
  async findAcrossPortals(opts: { email?: string; domain?: string; companyName?: string }) {
    if (!opts.email && !opts.domain && !opts.companyName) throw new GuardrailError("Give an email, domain or companyName.");
    const out = [];
    for (const p of allPortals()) {
      const v = await this.verify(p);
      if (!v.ok) {
        out.push({ portal: p.key, label: p.label, status: "unavailable", problem: v.problem });
        continue;
      }
      const hs = new HubSpotClient(p.token!, this.fetchImpl);
      const matches: any[] = [];
      if (opts.email) {
        const r = await hs.search("contacts", { filterGroups: [{ filters: [{ propertyName: "email", operator: "EQ", value: opts.email }] }], properties: ["firstname", "lastname", "email", "company"], limit: 5 });
        matches.push(...r.results.map((x) => ({ type: "contacts", ...this.shape(v, "contacts", x) })));
      }
      if (opts.domain) {
        const r = await hs.search("companies", { filterGroups: [{ filters: [{ propertyName: "domain", operator: "EQ", value: opts.domain }] }], properties: ["name", "domain"], limit: 5 });
        matches.push(...r.results.map((x) => ({ type: "companies", ...this.shape(v, "companies", x) })));
      }
      if (opts.companyName) {
        const r = await hs.search("companies", { query: opts.companyName, properties: ["name", "domain"], limit: 5 });
        matches.push(...r.results.map((x) => ({ type: "companies", ...this.shape(v, "companies", x) })));
      }
      out.push({ portal: p.key, label: p.label, status: "ok", matches });
    }
    return { results: out };
  }

  // ─── writes ────────────────────────────────────────────────────────────────

  /**
   * Find-or-create. Existing contacts/companies are returned untouched — never overwritten.
   * New records get the portal's default owner unless hubspot_owner_id is given.
   */
  createRecord(key: string, confirm: string | undefined, objectType: WriteType, properties: Record<string, string>, ctx: Ctx = {}) {
    return this.write(key, confirm, "create_record", ctx, async ({ p, v, hs }) => {
      assertNotBlocked(p, [properties.email, properties.domain, properties.website]);
      const idProp = IDENTITY_PROP[objectType];
      if (idProp) {
        const value = properties[idProp];
        if (!value) throw new GuardrailError(`Creating ${objectType} requires the "${idProp}" property (used to avoid duplicates).`);
        const existing = await hs.search(objectType, { filterGroups: [{ filters: [{ propertyName: idProp, operator: "EQ", value }] }], properties: DEFAULT_PROPS[objectType], limit: 1 });
        if (existing.results.length) {
          const r = existing.results[0];
          return { created: false, message: `A ${objectType} record with ${idProp}=${value} already exists; left unchanged.`, record: this.shape(v, objectType, r), objectType, recordId: String(r.id) };
        }
      }
      if (objectType === "deals" && !properties.dealname) throw new GuardrailError('Creating a deal requires "dealname".');
      if (objectType === "tickets" && !properties.subject) throw new GuardrailError('Creating a ticket requires "subject".');
      const owner: Record<string, string> = p.defaultOwnerId && !("hubspot_owner_id" in properties) ? { hubspot_owner_id: p.defaultOwnerId } : {};
      const r = await hs.create(objectType, { ...properties, ...owner });
      return { created: true, record: this.shape(v, objectType, r), objectType, recordId: String(r.id) };
    });
  }

  /** Changes only the named properties; returns before/after values. */
  updateRecord(key: string, confirm: string | undefined, objectType: WriteType, id: string, properties: Record<string, string>, ctx: Ctx = {}) {
    return this.write(key, confirm, "update_record", ctx, async ({ p, v, hs }) => {
      if (!Object.keys(properties).length) throw new GuardrailError("No properties given to update.");
      const idProp = IDENTITY_PROP[objectType];
      const before = await this.requireRecord(hs, p, objectType, id, [...new Set([...Object.keys(properties), ...(idProp ? [idProp, "website"] : [])])]);
      if (idProp) assertNotBlocked(p, [before.properties?.[idProp], before.properties?.website]);
      assertNotBlocked(p, [properties.email, properties.domain, properties.website]);
      const after = await hs.update(objectType, id, properties);
      const changes = Object.keys(properties).map((k) => ({ property: k, before: before.properties?.[k] ?? null, after: after.properties?.[k] ?? properties[k] }));
      return { updated: true, url: this.recordUrl(v, objectType, id), changes, objectType, recordId: id };
    });
  }

  createNote(key: string, confirm: string | undefined, objectType: AssocType, id: string, body: string, ctx: Ctx = {}) {
    return this.write(key, confirm, "create_note", ctx, async ({ p, v, hs }) => {
      await this.assertRecordNotBlocked(hs, p, objectType, id);
      const note = await hs.create("notes", { hs_note_body: body, hs_timestamp: new Date(this.now()).toISOString() });
      await hs.associateDefault("notes", String(note.id), objectType, id);
      return { noteId: String(note.id), attachedTo: { objectType, id, url: this.recordUrl(v, objectType, id) }, objectType: "notes", recordId: String(note.id) };
    });
  }

  createTask(
    key: string,
    confirm: string | undefined,
    t: { subject: string; body?: string; dueDate: string; priority?: "LOW" | "MEDIUM" | "HIGH"; taskType?: TaskType; ownerId?: string; relatedType?: AssocType; relatedId?: string; related?: { type: AssocType; id: string }[] },
    ctx: Ctx = {},
  ) {
    return this.write(key, confirm, "create_task", ctx, async ({ p, v, hs }) => {
      const due = new Date(t.dueDate);
      if (Number.isNaN(due.getTime())) throw new GuardrailError(`"${t.dueDate}" is not a valid date. Use YYYY-MM-DD or an ISO timestamp.`);
      if ((t.relatedType && !t.relatedId) || (!t.relatedType && t.relatedId)) throw new GuardrailError("Give both relatedType and relatedId, or neither.");
      const links = [...(t.relatedType && t.relatedId ? [{ type: t.relatedType, id: t.relatedId }] : []), ...(t.related ?? [])]
        .filter((l, i, all) => all.findIndex((x) => x.type === l.type && x.id === l.id) === i);
      // Check every record before creating anything, so a refused link never leaves a stray task.
      for (const l of links) await this.assertRecordNotBlocked(hs, p, l.type, l.id);
      if (t.ownerId !== undefined) assertRecordId(t.ownerId);
      const ownerId = t.ownerId ?? p.defaultOwnerId;
      const task = await hs.create("tasks", {
        hs_task_subject: t.subject,
        ...(t.body ? { hs_task_body: t.body } : {}),
        hs_timestamp: due.toISOString(),
        hs_task_status: "NOT_STARTED",
        hs_task_priority: t.priority ?? "MEDIUM",
        hs_task_type: t.taskType ?? "TODO",
        ...(ownerId ? { hubspot_owner_id: ownerId } : {}),
      });
      // The task exists from here on: report a failed link instead of throwing, so a retry doesn't create a duplicate.
      const linkedTo = [];
      const linkErrors = [];
      for (const l of links) {
        const link = { objectType: l.type, id: l.id, url: this.recordUrl(v, l.type, l.id) };
        try {
          await hs.associateDefault("tasks", String(task.id), l.type, l.id);
          linkedTo.push(link);
        } catch (e) {
          linkErrors.push({ ...link, error: (e as Error).message });
        }
      }
      return {
        taskId: String(task.id),
        due: due.toISOString(),
        taskType: t.taskType ?? "TODO",
        ownerId: ownerId ?? null,
        relatedTo: linkedTo[0] ?? null,
        linkedTo,
        ...(linkErrors.length ? { warning: "The task was created, but some links failed. Do not create it again.", linkErrors } : {}),
        objectType: "tasks",
        recordId: String(task.id),
      };
    });
  }

  /**
   * Adds options to one or more dropdown / checkbox / radio properties.
   * Append-only: existing options are kept exactly as they are (label, order,
   * hidden flag). Options whose value is already there are skipped, so a
   * repeat call changes nothing. Never removes or renames an option.
   */
  addPropertyOptions(key: string, confirm: string | undefined, objectType: WriteType, propertyNames: string[], options: OptionInput[], ctx: Ctx = {}) {
    return this.write(key, confirm, "add_property_options", ctx, async ({ hs }) => {
      const names = [...new Set(propertyNames.map((n) => n.trim()).filter(Boolean))];
      if (!names.length) throw new GuardrailError("Name at least one property.");
      if (!options.length) throw new GuardrailError("Give at least one option to add.");
      const seen = new Set<string>();
      for (const o of options) {
        if (!o.label.trim() || !o.value.trim()) throw new GuardrailError("Every option needs a label and a value.");
        if (o.value.includes(";")) throw new GuardrailError(`Option value "${o.value}" contains ";", which HubSpot uses to separate multi-select values.`);
        if (seen.has(o.value)) throw new GuardrailError(`Option value "${o.value}" is listed twice.`);
        seen.add(o.value);
      }

      // Check every property first, so nothing is changed if one of them is wrong.
      const defs = [];
      for (const name of names) {
        const def = await hs.getProperty(objectType, name);
        if (!def) throw new GuardrailError(`No ${objectType} property "${name}" in this portal. Use list_properties to find the internal name.`);
        if (def.type !== "enumeration" || def.fieldType === "booleancheckbox")
          throw new GuardrailError(`"${name}" is a ${def.type}/${def.fieldType} property; options can only be added to dropdown, multiple checkbox or radio properties.`);
        const existing: any[] = def.options ?? [];
        for (const o of options) {
          const sameLabel = existing.find((e) => e.label === o.label && e.value !== o.value);
          if (sameLabel) throw new GuardrailError(`"${name}" already has the label "${o.label}" (value "${sameLabel.value}"). Use a different label.`);
        }
        defs.push({ name, existing });
      }

      const results = [];
      for (const { name, existing } of defs) {
        const have = new Set(existing.map((e) => String(e.value)));
        const toAdd = options.filter((o) => !have.has(o.value));
        const already = options.filter((o) => have.has(o.value)).map((o) => o.value);
        if (toAdd.length) {
          let order = existing.reduce((m, e) => Math.max(m, Number(e.displayOrder ?? -1)), -1);
          const merged = [
            ...existing,
            ...toAdd.map((o) => ({ label: o.label, value: o.value, ...(o.description ? { description: o.description } : {}), displayOrder: ++order, hidden: false })),
          ];
          await hs.updateProperty(objectType, name, { options: merged });
        }
        results.push({ property: name, added: toAdd.map((o) => o.value), alreadyPresent: already, optionCountBefore: existing.length, optionCountAfter: existing.length + toAdd.length });
      }
      return { results, objectType: "properties", recordId: undefined };
    });
  }

  /**
   * Changes a task's subject, notes, due date, status, priority or owner. Only
   * the fields given change. Refused when the task is linked to a blocked contact
   * or company, like the other writes.
   */
  updateTask(
    key: string,
    confirm: string | undefined,
    id: string,
    t: { subject?: string; body?: string; dueDate?: string; status?: TaskStatus; priority?: "LOW" | "MEDIUM" | "HIGH"; ownerId?: string },
    ctx: Ctx = {},
  ) {
    return this.write(key, confirm, "update_task", ctx, async ({ p, hs }) => {
      const props: Record<string, string> = {};
      if (t.subject !== undefined) {
        if (!t.subject.trim()) throw new GuardrailError("Subject can't be empty.");
        props.hs_task_subject = t.subject;
      }
      if (t.body !== undefined) props.hs_task_body = t.body;
      if (t.dueDate !== undefined) {
        const due = new Date(t.dueDate);
        if (Number.isNaN(due.getTime())) throw new GuardrailError(`"${t.dueDate}" is not a valid date. Use YYYY-MM-DD or an ISO timestamp.`);
        props.hs_timestamp = due.toISOString();
      }
      if (t.status !== undefined) props.hs_task_status = t.status;
      if (t.priority !== undefined) props.hs_task_priority = t.priority;
      if (t.ownerId !== undefined) {
        assertRecordId(t.ownerId);
        props.hubspot_owner_id = t.ownerId;
      }
      if (!Object.keys(props).length) throw new GuardrailError("Nothing to change: give subject, body, dueDate, status, priority or ownerId.");

      const before = await this.requireRecord(hs, p, "tasks", id, Object.keys(props));
      for (const type of ["contacts", "companies"] as const) {
        const linked = await hs.listAssociations("tasks", id, type);
        for (const l of linked.results) await this.assertRecordNotBlocked(hs, p, type, String(l.toObjectId));
      }
      const after = await hs.update("tasks", id, props);
      const changes = Object.keys(props).map((k) => ({ property: k, before: before.properties?.[k] ?? null, after: after.properties?.[k] ?? props[k] }));
      return { updated: true, taskId: id, changes, objectType: "tasks", recordId: id };
    });
  }

  /** Links two records in the SAME portal. */
  associate(key: string, confirm: string | undefined, fromType: AssocType, fromId: string, toType: AssocType, toId: string, ctx: Ctx = {}) {
    return this.write(key, confirm, "associate", ctx, async ({ p, hs }) => {
      await this.assertRecordNotBlocked(hs, p, fromType, fromId);
      await this.assertRecordNotBlocked(hs, p, toType, toId);
      await hs.associateDefault(fromType, fromId, toType, toId);
      return { associated: true, from: { objectType: fromType, id: fromId }, to: { objectType: toType, id: toId }, objectType: fromType, recordId: fromId };
    });
  }
}
