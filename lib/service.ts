/**
 * Business logic behind the MCP tools. Every call names a portal; every
 * write passes the guardrails in guardrails.ts. Kept free of MCP types so it
 * can be unit-tested against a mocked fetch.
 */
import { audit } from "./audit";
import { assertConfirmed, assertNotBlocked, assertRecordId, assertWritable } from "./guardrails";
import { HubSpotClient, HubSpotError, type Fetch } from "./hubspot";
import { allPortals, getPortal, GuardrailError, portalTag, type ResolvedPortal } from "./portals";

export const READ_TYPES = ["contacts", "companies", "deals", "tickets", "tasks"] as const;
export const WRITE_TYPES = ["contacts", "companies", "deals", "tickets"] as const;
export const ASSOC_TYPES = ["contacts", "companies", "deals", "tickets"] as const;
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
  tasks: ["hs_task_subject", "hs_task_body", "hs_task_status", "hs_task_priority", "hs_timestamp"],
};

/** Property used to find-or-create, and to read the domain-bearing value for the blocklist. */
const IDENTITY_PROP: Partial<Record<string, string>> = { contacts: "email", companies: "domain" };

const VERIFY_TTL_MS = 10 * 60 * 1000;

export const TASK_STATUSES = ["NOT_STARTED", "IN_PROGRESS", "WAITING", "COMPLETED", "DEFERRED"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** HubSpot's legal-basis values; required only when the portal has data privacy (GDPR) settings on. */
export const LEGAL_BASES = [
  "LEGITIMATE_INTEREST_PQL",
  "LEGITIMATE_INTEREST_CLIENT",
  "LEGITIMATE_INTEREST_OTHER",
  "PERFORMANCE_OF_CONTRACT",
  "CONSENT_WITH_NOTICE",
  "NON_GDPR",
  "PROCESS_AND_STORE",
] as const;
export type LegalBasis = (typeof LEGAL_BASES)[number];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
    const props = r.results
      .filter((x) => !needle || x.name.toLowerCase().includes(needle) || String(x.label).toLowerCase().includes(needle))
      .map((x) => ({ name: x.name, label: x.label, type: x.type, fieldType: x.fieldType, options: x.options?.length ? x.options.map((o: any) => o.value) : undefined }));
    return { tag: portalTag(p), count: props.length, properties: props };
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

  /** Find-or-create. Existing contacts/companies are returned untouched — never overwritten. */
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
      const r = await hs.create(objectType, properties);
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
    t: { subject: string; body?: string; dueDate: string; priority?: "LOW" | "MEDIUM" | "HIGH"; relatedType?: AssocType; relatedId?: string },
    ctx: Ctx = {},
  ) {
    return this.write(key, confirm, "create_task", ctx, async ({ p, v, hs }) => {
      const due = new Date(t.dueDate);
      if (Number.isNaN(due.getTime())) throw new GuardrailError(`"${t.dueDate}" is not a valid date. Use YYYY-MM-DD or an ISO timestamp.`);
      if ((t.relatedType && !t.relatedId) || (!t.relatedType && t.relatedId)) throw new GuardrailError("Give both relatedType and relatedId, or neither.");
      if (t.relatedType && t.relatedId) await this.assertRecordNotBlocked(hs, p, t.relatedType, t.relatedId);
      const task = await hs.create("tasks", {
        hs_task_subject: t.subject,
        ...(t.body ? { hs_task_body: t.body } : {}),
        hs_timestamp: due.toISOString(),
        hs_task_status: "NOT_STARTED",
        hs_task_priority: t.priority ?? "MEDIUM",
        hs_task_type: "TODO",
      });
      if (t.relatedType && t.relatedId) await hs.associateDefault("tasks", String(task.id), t.relatedType, t.relatedId);
      return {
        taskId: String(task.id),
        due: due.toISOString(),
        relatedTo: t.relatedType ? { objectType: t.relatedType, id: t.relatedId, url: this.recordUrl(v, t.relatedType, t.relatedId!) } : null,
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
   * Changes a task's subject, notes, due date, status or priority. Only the
   * fields given change. Refused when the task is linked to a blocked contact
   * or company, like the other writes.
   */
  updateTask(
    key: string,
    confirm: string | undefined,
    id: string,
    t: { subject?: string; body?: string; dueDate?: string; status?: TaskStatus; priority?: "LOW" | "MEDIUM" | "HIGH" },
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
      if (!Object.keys(props).length) throw new GuardrailError("Nothing to change: give subject, body, dueDate, status or priority.");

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

  // ─── email subscriptions ───────────────────────────────────────────────────

  /** Finds the portal's contact for an email; refuses when there is none (catches typos and wrong portals). */
  private async requireContactByEmail(hs: HubSpotClient, p: ResolvedPortal, email: string) {
    const clean = email.trim();
    if (!EMAIL_RE.test(clean)) throw new GuardrailError("That is not a valid email address.");
    const r = await hs.search("contacts", { filterGroups: [{ filters: [{ propertyName: "email", operator: "EQ", value: clean }] }], properties: ["email"], limit: 1 });
    if (!r.results.length)
      throw new GuardrailError(`No contact with that email exists in ${portalTag(p)}. Check the address and the portal; subscriptions are only changed for this portal's own contacts.`);
    return { email: clean, contactId: String(r.results[0].id) };
  }

  /** Turns HubSpot's missing-scope answer into a plain instruction. */
  private scopeHint(e: unknown, p: ResolvedPortal, scope: string): never {
    if (e instanceof HubSpotError && (e.status === 401 || e.status === 403))
      throw new HubSpotError(
        `${e.message}. The ${p.label} app token probably lacks the ${scope} scope: add it to the "Claude Multi-Portal Connector" app in that portal (Settings → Integrations → Private Apps), then retry.`,
        e.status,
        e.body,
      );
    throw e;
  }

  /** Read-only: the contact's email subscription types and their status. */
  async getEmailSubscriptions(key: string, email: string) {
    const { p, v, hs } = await this.open(key);
    const c = await this.requireContactByEmail(hs, p, email);
    let defs, statuses;
    try {
      [defs, statuses] = await Promise.all([hs.subscriptionDefinitions(), hs.subscriptionStatuses(c.email)]);
    } catch (e) {
      this.scopeHint(e, p, "communication_preferences.read");
    }
    const byId = new Map(statuses.results.map((s) => [String(s.subscriptionId), s]));
    return {
      tag: portalTag(p),
      contactId: c.contactId,
      url: this.recordUrl(v, "contacts", c.contactId),
      subscriptions: defs.results
        .filter((d) => !d.communicationMethod || d.communicationMethod.toUpperCase() === "EMAIL")
        .map((d) => {
          const s = byId.get(String(d.id));
          return {
            id: String(d.id),
            name: d.name,
            status: s?.status ?? "NOT_SPECIFIED",
            ...(s?.timestamp ? { since: s.timestamp } : {}),
            ...(s?.source ? { source: s.source } : {}),
            ...(s?.legalBasisExplanation ? { reason: s.legalBasisExplanation } : {}),
          };
        }),
    };
  }

  /**
   * Opts a contact OUT of one email subscription type, or out of all email.
   * Unsubscribe only: there is no way to subscribe someone through this
   * connector. HubSpot records the change, with its date and the explanation,
   * in the contact's subscription history.
   */
  unsubscribeEmail(
    key: string,
    confirm: string | undefined,
    opts: { email: string; subscription: string; explanation: string; legalBasis?: LegalBasis },
    ctx: Ctx = {},
  ) {
    return this.write(key, confirm, "unsubscribe_email", ctx, async ({ p, v, hs }) => {
      const explanation = opts.explanation.trim();
      if (!explanation) throw new GuardrailError("Give an explanation (for example the date and the person's words), so the opt-out record says why.");
      assertNotBlocked(p, [opts.email]);
      const c = await this.requireContactByEmail(hs, p, opts.email);
      const base = { contactId: c.contactId, url: this.recordUrl(v, "contacts", c.contactId), objectType: "contacts", recordId: c.contactId };
      const want = opts.subscription.trim();

      try {
        if (want.toLowerCase() === "all") {
          const r = await hs.unsubscribeAll(c.email);
          return { unsubscribed: true, scope: "all email", affected: (r?.results ?? []).map((s) => String(s.subscriptionId)), ...base };
        }

        const defs = (await hs.subscriptionDefinitions()).results.filter((d) => !d.communicationMethod || d.communicationMethod.toUpperCase() === "EMAIL");
        const def = /^\d+$/.test(want) ? defs.find((d) => String(d.id) === want) : defs.find((d) => d.name.trim().toLowerCase() === want.toLowerCase());
        if (!def)
          throw new GuardrailError(`No email subscription type "${want}" in ${portalTag(p)}. Available: ${defs.map((d) => `"${d.name}" (${d.id})`).join(", ") || "none"}; or use "all".`);

        const current = (await hs.subscriptionStatuses(c.email)).results.find((s) => String(s.subscriptionId) === String(def.id));
        if (current?.status === "UNSUBSCRIBED")
          return { unsubscribed: true, changed: false, message: "Already unsubscribed; nothing changed.", subscription: { id: String(def.id), name: def.name }, since: current.timestamp, ...base };

        const after = await hs.unsubscribeOne(c.email, String(def.id), explanation, opts.legalBasis);
        return {
          unsubscribed: true,
          changed: true,
          subscription: { id: String(def.id), name: def.name },
          before: current?.status ?? "NOT_SPECIFIED",
          after: after?.status ?? "UNSUBSCRIBED",
          ...(after?.timestamp ? { at: after.timestamp } : {}),
          ...base,
        };
      } catch (e) {
        if (e instanceof GuardrailError) throw e;
        this.scopeHint(e, p, "communication_preferences.write");
      }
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
