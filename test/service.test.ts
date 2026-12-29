import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { domainOf, isBlockedDomain } from "@/lib/guardrails";
import { GuardrailError } from "@/lib/portals";
import { ASSOC_TYPES, READ_TYPES, Service, WRITE_TYPES } from "@/lib/service";

/**
 * Minimal fake HubSpot: one in-memory store per token, keyed by Hub ID.
 * Covers only the endpoints the service uses.
 */
type Rec = { id: string; properties: Record<string, string> };
function fakeHubSpot(portals: Record<string, string>) {
  // token -> hubId
  const stores = new Map<string, Map<string, Map<string, Rec>>>(); // hubId -> type -> id -> rec
  const assoc: { hub: string; from: string; fromId: string; to: string; toId: string }[] = [];
  let next = 1000;
  const calls: { method: string; path: string }[] = [];
  const propStores = new Map<string, Map<string, any>>(); // `${hub}:${type}` -> name -> definition
  const props = (hub: string, type: string) => {
    const k = `${hub}:${type}`;
    if (!propStores.has(k)) propStores.set(k, new Map());
    return propStores.get(k)!;
  };
  const scopeless = new Set<string>(); // hubs whose app lacks the schema write scope
  const dispositions = new Map<string, { id: string; label: string; deleted?: boolean }[]>(); // hub -> call outcomes
  const store = (hub: string, type: string) => {
    if (!stores.has(hub)) stores.set(hub, new Map());
    const s = stores.get(hub)!;
    if (!s.has(type)) s.set(type, new Map());
    return s.get(type)!;
  };
  const json = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    calls.push({ method, path: u.pathname });
    const token = String((init?.headers as any)?.Authorization ?? "").replace("Bearer ", "");
    const hub = portals[token];
    if (!hub) return json(401, { message: "Authentication credentials not found." });
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const parts = u.pathname.split("/").filter(Boolean);

    if (u.pathname === "/account-info/v3/details") return json(200, { portalId: Number(hub), accountType: "STANDARD", uiDomain: "app.hubspot.com" });
    if (u.pathname === "/crm/v3/owners") {
      const all = [
        { id: "501", firstName: "Ann", lastName: "Lee", email: "ann@example.com" },
        { id: "502", firstName: "Bo", email: "bo@example.com" },
      ];
      return u.searchParams.get("after") ? json(200, { results: [all[1]] }) : json(200, { results: [all[0]], paging: { next: { after: "1" } } });
    }
    if (u.pathname === "/calling/v1/dispositions") {
      if (!dispositions.has(hub)) return json(403, { message: "This app hasn't been granted all required scopes." });
      return json(200, dispositions.get(hub));
    }

    // /crm/v3/properties/{type}
    if (parts[0] === "crm" && parts[1] === "v3" && parts[2] === "properties" && !parts[4]) {
      return json(200, { results: [...props(hub, parts[3]).values()] });
    }

    // /crm/v3/properties/{type}/{name}
    if (parts[0] === "crm" && parts[1] === "v3" && parts[2] === "properties" && parts[4]) {
      const def = props(hub, parts[3]).get(decodeURIComponent(parts[4]));
      if (!def) return json(404, { message: "Property not found" });
      if (method === "PATCH") {
        if (scopeless.has(hub)) return json(403, { message: "This app hasn't been granted all required scopes." });
        Object.assign(def, body);
      }
      return json(200, def);
    }

    // /crm/v3/objects/{type}/search
    if (parts[0] === "crm" && parts[1] === "v3" && parts[2] === "objects") {
      const type = parts[3];
      const s = store(hub, type);
      if (parts[4] === "search") {
        const f = body.filterGroups?.[0]?.filters ?? [];
        const num = (v: unknown) => (/^\d+$/.test(String(v)) ? Number(v) : Date.parse(String(v)));
        const match = (r: Rec, x: any) => {
          const have = r.properties[x.propertyName];
          switch (x.operator) {
            case "EQ":
              return (have ?? "").toLowerCase() === String(x.value).toLowerCase();
            case "GTE":
              return have !== undefined && num(have) >= num(x.value);
            case "GT":
              return have !== undefined && num(have) > num(x.value);
            case "LTE":
              return have !== undefined && num(have) <= num(x.value);
            case "LT":
              return have !== undefined && num(have) < num(x.value);
            default:
              return true;
          }
        };
        const results = [...s.values()].filter((r) => f.every((x: any) => match(r, x))).map((r) => ({ id: r.id, properties: Object.fromEntries((body.properties ?? []).filter((p: string) => p in r.properties).map((p: string) => [p, r.properties[p]])) }));
        return json(200, { total: results.length, results });
      }
      if (parts[4] === "batch") return json(200, { results: body.inputs.map((i: any) => s.get(i.id)).filter(Boolean) });
      if (parts.length === 4 && method === "POST") {
        const r = { id: String(next++), properties: { ...body.properties } };
        s.set(r.id, r);
        return json(201, r);
      }
      const r = s.get(parts[4]);
      if (!r) return json(404, { message: "Object not found" });
      if (method === "PATCH") {
        Object.assign(r.properties, body.properties);
        return json(200, r);
      }
      const want = u.searchParams.get("associations");
      if (want) {
        const associations: Record<string, { results: { id: string; type: string }[] }> = {};
        for (const to of want.split(",")) {
          const ids = assoc
            .filter((a) => a.hub === hub && ((a.from === type && a.fromId === r.id && a.to === to) || (a.to === type && a.toId === r.id && a.from === to)))
            .map((a) => (a.from === to ? a.fromId : a.toId));
          if (ids.length) associations[to] = { results: ids.map((id) => ({ id, type: `${type}_to_${to}` })) };
        }
        return json(200, { ...r, ...(Object.keys(associations).length ? { associations } : {}) });
      }
      return json(200, r);
    }
    if (parts[0] === "crm" && parts[1] === "v4" && parts[2] === "objects") {
      const [, , , from, fromId, , kind, to, toId] = parts;
      if (method === "PUT" && kind === "default") {
        assoc.push({ hub, from, fromId, to, toId });
        return json(200, {});
      }
      // list associations: /crm/v4/objects/{from}/{id}/associations/{to}
      const toType = parts[6];
      const results = assoc.filter((a) => a.hub === hub && ((a.to === from && a.toId === fromId && a.from === toType) || (a.from === from && a.fromId === fromId && a.to === toType)))
        .map((a) => ({ toObjectId: a.from === toType ? a.fromId : a.toId }));
      return json(200, { results });
    }
    return json(404, { message: `unhandled ${method} ${u.pathname}` });
  };
  return { fetchImpl: fetchImpl as typeof fetch, store, calls, assoc, props, scopeless, dispositions };
}

const ENV = {
  HS_TOKEN_NEWDAWN: "tok-nd",
  HS_PORTAL_ID_NEWDAWN: "246454273",
  HS_TOKEN_CLAY: "tok-clay",
  HS_PORTAL_ID_CLAY: "111",
  HS_TOKEN_SQG: "tok-sqg",
  HS_PORTAL_ID_SQG: "222",
  HS_TOKEN_CCUSA: "tok-cc",
};

let hs: ReturnType<typeof fakeHubSpot>;
let svc: Service;
beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
  vi.spyOn(console, "log").mockImplementation(() => {});
  hs = fakeHubSpot({ "tok-nd": "246454273", "tok-clay": "111", "tok-sqg": "222", "tok-cc": "248311576" });
  svc = new Service(hs.fetchImpl);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("domain helpers", () => {
  it("extracts domains", () => {
    expect(domainOf("Ann@Hologic.com")).toBe("hologic.com");
    expect(domainOf("https://www.hologic.com/x")).toBe("hologic.com");
    expect(domainOf("hologic.com")).toBe("hologic.com");
  });
  it("blocks subdomains too", () => {
    expect(isBlockedDomain("eu.hologic.com", ["hologic.com"])).toBe(true);
    expect(isBlockedDomain("nothologic.com", ["hologic.com"])).toBe(false);
  });
});

describe("portal verification", () => {
  it("marks unconfigured portals unavailable without breaking the others", async () => {
    const r = await svc.listPortals();
    for (const k of ["ndconsulting", "korma", "viola"]) expect(r.find((p) => p.portal === k)!.status).toBe("unavailable");
    expect(r.find((p) => p.portal === "sqg")!.status).toBe("ok");
  });

  it("lists all portals as ok when tokens match", async () => {
    const r = await svc.listPortals();
    const ok = Object.fromEntries(r.map((p) => [p.portal, p.status]));
    expect(ok).toMatchObject({ newdawn: "ok", clay: "ok", sqg: "ok" });
    expect(r.map((p) => p.portal)).toEqual(["newdawn", "ndconsulting", "sqg", "korma", "viola", "clay", "ccusa"]);
  });

  it("disables a portal whose token belongs to a different Hub ID (swapped tokens)", async () => {
    vi.stubEnv("HS_TOKEN_SQG", "tok-clay"); // Clay's token pasted into SQG's slot
    const r = await svc.listPortals();
    const sqg = r.find((p) => p.portal === "sqg")!;
    expect(sqg.status).toBe("unavailable");
    expect(sqg.problem).toMatch(/MISMATCH/);
    await expect(svc.search("sqg", "contacts", {})).rejects.toThrow(/MISMATCH/);
  });

  it("reports the real Hub ID when the expected ID is not set", async () => {
    vi.stubEnv("HS_PORTAL_ID_SQG", "");
    const r = await svc.listPortals();
    expect(r.find((p) => p.portal === "sqg")!.problem).toMatch(/HS_PORTAL_ID_SQG=222/);
  });

  it("marks a portal unavailable with no token", async () => {
    vi.stubEnv("HS_TOKEN_CLAY", "");
    const r = await svc.listPortals();
    expect(r.find((p) => p.portal === "clay")!.problem).toMatch(/No access token/);
  });

  it("rejects unknown portals", async () => {
    await expect(svc.search("notaportal", "contacts", {})).rejects.toThrow(/Unknown portal/);
  });
});

describe("write guardrails", () => {
  it("refuses a write when confirm_portal does not match", async () => {
    await expect(svc.createRecord("sqg", "newdawn", "contacts", { email: "a@b.com" })).rejects.toThrow(GuardrailError);
    await expect(svc.createRecord("sqg", undefined, "contacts", { email: "a@b.com" })).rejects.toThrow(/confirm_portal/);
    expect(hs.calls.filter((c) => c.method === "POST" && c.path === "/crm/v3/objects/contacts")).toHaveLength(0);
  });

  it("refuses hologic.com contacts in the insurance portals but allows them in sqg", async () => {
    await expect(svc.createRecord("newdawn", "newdawn", "contacts", { email: "pat@hologic.com" })).rejects.toThrow(/blocked/);
    await expect(svc.createRecord("clay", "clay", "contacts", { email: "pat@HOLOGIC.com" })).rejects.toThrow(/blocked/);
    await expect(svc.createRecord("newdawn", "newdawn", "companies", { domain: "www.hologic.com", name: "Hologic" })).rejects.toThrow(/blocked/);
    const ok = await svc.createRecord("sqg", "sqg", "contacts", { email: "pat@hologic.com" });
    expect(ok.created).toBe(true);
  });

  it("honors extra blocked domains from env", async () => {
    vi.stubEnv("BLOCKED_DOMAINS_SQG", "example.org");
    await expect(svc.createRecord("sqg", "sqg", "contacts", { email: "x@example.org" })).rejects.toThrow(/blocked/);
  });

  it("find-or-create never overwrites an existing contact", async () => {
    const first = await svc.createRecord("sqg", "sqg", "contacts", { email: "ann@acme.com", firstname: "Ann" });
    const second = await svc.createRecord("sqg", "sqg", "contacts", { email: "ann@acme.com", firstname: "CHANGED" });
    expect(second.created).toBe(false);
    expect(second.record.id).toBe(first.record.id);
    expect(hs.store("222", "contacts").get(first.record.id)!.properties.firstname).toBe("Ann");
  });

  it("refuses to write to a record ID from another portal", async () => {
    const nd = await svc.createRecord("newdawn", "newdawn", "contacts", { email: "client@x.com" });
    const id = nd.record.id;
    await expect(svc.createNote("sqg", "sqg", "contacts", id, "hi")).rejects.toThrow(/different portal/);
    await expect(svc.updateRecord("sqg", "sqg", "contacts", id, { firstname: "X" })).rejects.toThrow(/different portal/);
    await expect(svc.associate("sqg", "sqg", "contacts", id, "companies", "999999")).rejects.toThrow(/different portal/);
  });

  it("refuses a note on an existing blocked-domain contact", async () => {
    // seeded directly, as if it predates the connector
    hs.store("246454273", "contacts").set("55", { id: "55", properties: { email: "old@hologic.com" } });
    await expect(svc.createNote("newdawn", "newdawn", "contacts", "55", "note")).rejects.toThrow(/blocked/);
    await expect(svc.createTask("newdawn", "newdawn", { subject: "x", dueDate: "2026-11-05", relatedType: "contacts", relatedId: "55" })).rejects.toThrow(/blocked/);
  });

  it("refuses to change an email to a blocked domain", async () => {
    const c = await svc.createRecord("clay", "clay", "contacts", { email: "a@ok.com" });
    await expect(svc.updateRecord("clay", "clay", "contacts", c.record.id, { email: "a@hologic.com" })).rejects.toThrow(/blocked/);
  });

  it("update returns before/after for named properties only", async () => {
    const c = await svc.createRecord("sqg", "sqg", "contacts", { email: "b@acme.com", jobtitle: "QA" });
    const u = await svc.updateRecord("sqg", "sqg", "contacts", c.record.id, { jobtitle: "Director QA" });
    expect(u.changes).toEqual([{ property: "jobtitle", before: "QA", after: "Director QA" }]);
  });

  it("creates and reads back notes and tasks, tagged with the portal", async () => {
    const c = await svc.createRecord("sqg", "sqg", "contacts", { email: "c@acme.com" });
    const n = await svc.createNote("sqg", "sqg", "contacts", c.record.id, "Intro call went well");
    expect(n.tag).toBe("[portal: sqg — Software Quality Guru]");
    const notes = await svc.getNotes("sqg", "contacts", c.record.id);
    expect(notes.notes.map((x) => x.body)).toEqual(["Intro call went well"]);
    const t = await svc.createTask("sqg", "sqg", { subject: "Follow up", dueDate: "2026-11-05", relatedType: "contacts", relatedId: c.record.id });
    expect(t.relatedTo?.id).toBe(c.record.id);
    await expect(svc.createTask("sqg", "sqg", { subject: "x", dueDate: "not a date" })).rejects.toThrow(/valid date/);
  });

  it("rejects non-numeric record IDs", async () => {
    await expect(svc.getRecord("sqg", "contacts", "../../account")).rejects.toThrow(/valid HubSpot record ID/);
  });

  it("writes an audit line with IDs only", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await svc.createRecord("sqg", "sqg", "contacts", { email: "secret@acme.com", firstname: "Secret" });
    const line = JSON.parse(String(log.mock.calls.at(-1)![0]));
    expect(line).toMatchObject({ audit: true, portal: "sqg", tool: "create_record", outcome: "ok" });
    expect(JSON.stringify(line)).not.toMatch(/secret@acme|Secret/);
  });
});

describe("find_across_portals", () => {
  it("shows which portal a contact lives in", async () => {
    await svc.createRecord("clay", "clay", "contacts", { email: "medicare@client.com" });
    const r = await svc.findAcrossPortals({ email: "medicare@client.com" });
    const hits = Object.fromEntries(r.results.map((p: any) => [p.portal, p.matches?.length ?? 0]));
    expect(hits).toMatchObject({ newdawn: 0, clay: 1, sqg: 0 });
  });
});

describe("rate limiting", () => {
  it("retries on 429", async () => {
    let n = 0;
    const inner = hs.fetchImpl;
    const flaky = (async (u: any, i: any) => (n++ === 1 ? new Response("{}", { status: 429, headers: { "retry-after": "0" } }) : inner(u, i))) as typeof fetch;
    const s2 = new Service(flaky);
    const r = await s2.search("sqg", "contacts", {});
    expect(r.total).toBe(0);
    expect(n).toBe(3); // verify + 429 + retry
  });
});

describe("add_property_options", () => {
  const RES = ["sqg_resources_downloaded", "sqg_first_resource", "sqg_last_resource"];
  const seed = () => {
    for (const name of RES)
      hs.props("222", "contacts").set(name, {
        name,
        type: "enumeration",
        fieldType: name === "sqg_resources_downloaded" ? "checkbox" : "select",
        options: [
          { label: "SOUP Evaluation Template", value: "soup", displayOrder: 0, hidden: false },
          { label: "Old thing", value: "old", displayOrder: 1, hidden: true },
        ],
      });
  };

  it("appends an option to every named property and keeps existing ones untouched", async () => {
    seed();
    const r = await svc.addPropertyOptions("sqg", "sqg", "contacts", RES, [{ label: "SOUP risk triage scorer (tool)", value: "tool_soup" }]);
    expect(r.tag).toBe("[portal: sqg — Software Quality Guru]");
    expect(r.results.map((x) => [x.property, x.added, x.optionCountAfter])).toEqual(RES.map((n) => [n, ["tool_soup"], 3]));
    for (const name of RES) {
      const opts = hs.props("222", "contacts").get(name).options;
      expect(opts.map((o: any) => o.value)).toEqual(["soup", "old", "tool_soup"]);
      expect(opts[1]).toEqual({ label: "Old thing", value: "old", displayOrder: 1, hidden: true });
      expect(opts[2]).toMatchObject({ displayOrder: 2, hidden: false });
    }
  });

  it("is idempotent: a repeat call adds nothing and sends no update", async () => {
    seed();
    await svc.addPropertyOptions("sqg", "sqg", "contacts", RES, [{ label: "SOUP risk triage scorer (tool)", value: "tool_soup" }]);
    const patches = () => hs.calls.filter((c) => c.method === "PATCH" && c.path.startsWith("/crm/v3/properties")).length;
    const before = patches();
    const r = await svc.addPropertyOptions("sqg", "sqg", "contacts", RES, [{ label: "SOUP risk triage scorer (tool)", value: "tool_soup" }]);
    expect(r.results.every((x) => x.added.length === 0 && x.alreadyPresent[0] === "tool_soup")).toBe(true);
    expect(patches()).toBe(before);
  });

  it("changes nothing when any named property is missing or not a dropdown", async () => {
    seed();
    hs.props("222", "contacts").set("notes_text", { name: "notes_text", type: "string", fieldType: "text" });
    await expect(svc.addPropertyOptions("sqg", "sqg", "contacts", ["sqg_first_resource", "nope"], [{ label: "X", value: "x" }])).rejects.toThrow(/No contacts property "nope"/);
    await expect(svc.addPropertyOptions("sqg", "sqg", "contacts", ["sqg_first_resource", "notes_text"], [{ label: "X", value: "x" }])).rejects.toThrow(/dropdown/);
    expect(hs.calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
  });

  it("refuses bad option input and a label already used by another value", async () => {
    seed();
    await expect(svc.addPropertyOptions("sqg", "sqg", "contacts", RES, [{ label: "A", value: "a;b" }])).rejects.toThrow(/";"/);
    await expect(svc.addPropertyOptions("sqg", "sqg", "contacts", RES, [{ label: "A", value: "a" }, { label: "B", value: "a" }])).rejects.toThrow(/twice/);
    await expect(svc.addPropertyOptions("sqg", "sqg", "contacts", RES, [{ label: "SOUP Evaluation Template", value: "soup2" }])).rejects.toThrow(/already has the label/);
  });

  it("needs confirm_portal, and reports a missing schema scope plainly", async () => {
    seed();
    await expect(svc.addPropertyOptions("sqg", "newdawn", "contacts", RES, [{ label: "X", value: "x" }])).rejects.toThrow(/confirm_portal/);
    hs.scopeless.add("222");
    await expect(svc.addPropertyOptions("sqg", "sqg", "contacts", ["sqg_first_resource"], [{ label: "X", value: "x" }])).rejects.toThrow(/scopes.*HTTP 403/);
  });

  it("can't reach another portal's property", async () => {
    seed(); // seeded in sqg only
    await expect(svc.addPropertyOptions("newdawn", "newdawn", "contacts", ["sqg_first_resource"], [{ label: "X", value: "x" }])).rejects.toThrow(/No contacts property/);
  });
});

describe("update_task", () => {
  it("moves a due date and marks a task done, returning before/after", async () => {
    const c = await svc.createRecord("sqg", "sqg", "contacts", { email: "p@acme.com" });
    const t = await svc.createTask("sqg", "sqg", { subject: "Follow-up 2", dueDate: "2026-11-30", relatedType: "contacts", relatedId: c.record.id });
    const u = await svc.updateTask("sqg", "sqg", t.taskId, { dueDate: "2026-12-07T14:00:00Z" });
    expect(u.changes).toEqual([{ property: "hs_timestamp", before: "2026-11-30T00:00:00.000Z", after: "2026-12-07T14:00:00.000Z" }]);
    const d = await svc.updateTask("sqg", "sqg", t.taskId, { status: "COMPLETED" });
    expect(d.changes).toEqual([{ property: "hs_task_status", before: "NOT_STARTED", after: "COMPLETED" }]);
    expect(hs.store("222", "tasks").get(t.taskId)!.properties.hs_task_subject).toBe("Follow-up 2");
  });

  it("refuses an empty change, a bad date and a task from another portal", async () => {
    const t = await svc.createTask("sqg", "sqg", { subject: "x", dueDate: "2026-11-30" });
    await expect(svc.updateTask("sqg", "sqg", t.taskId, {})).rejects.toThrow(/Nothing to change/);
    await expect(svc.updateTask("sqg", "sqg", t.taskId, { dueDate: "someday" })).rejects.toThrow(/valid date/);
    await expect(svc.updateTask("sqg", "sqg", t.taskId, { subject: " " })).rejects.toThrow(/empty/);
    await expect(svc.updateTask("newdawn", "newdawn", t.taskId, { status: "COMPLETED" })).rejects.toThrow(/different portal/);
  });

  it("refuses a task linked to a blocked-domain contact", async () => {
    hs.store("246454273", "contacts").set("55", { id: "55", properties: { email: "old@hologic.com" } });
    hs.store("246454273", "tasks").set("77", { id: "77", properties: { hs_task_subject: "x", hs_task_status: "NOT_STARTED" } });
    hs.assoc.push({ hub: "246454273", from: "tasks", fromId: "77", to: "contacts", toId: "55" });
    await expect(svc.updateTask("newdawn", "newdawn", "77", { status: "COMPLETED" })).rejects.toThrow(/blocked/);
    expect(hs.store("246454273", "tasks").get("77")!.properties.hs_task_status).toBe("NOT_STARTED");
  });
});

describe("owners", () => {
  const DANI = "88599841";
  const props = (hub: string, type: string, id: string) => hs.store(hub, type).get(id)!.properties;

  it("lists owners across pages, with the portal default", async () => {
    const r = await svc.listOwners("ccusa");
    expect(r.defaultOwnerId).toBe(DANI);
    expect(r.owners).toEqual([
      { ownerId: "501", name: "Ann Lee", email: "ann@example.com" },
      { ownerId: "502", name: "Bo", email: "bo@example.com" },
    ]);
    expect((await svc.listOwners("sqg")).defaultOwnerId).toBeNull();
  });

  it("assigns new ccusa tasks and records to the default owner", async () => {
    const t = await svc.createTask("ccusa", "ccusa", { subject: "x", dueDate: "2027-01-04" });
    expect(t.ownerId).toBe(DANI);
    expect(props("248311576", "tasks", t.taskId).hubspot_owner_id).toBe(DANI);
    const c = await svc.createRecord("ccusa", "ccusa", "contacts", { email: "p@acme.com" });
    expect(props("248311576", "contacts", c.record.id).hubspot_owner_id).toBe(DANI);
  });

  it("lets a named owner win over the default", async () => {
    const t = await svc.createTask("ccusa", "ccusa", { subject: "x", dueDate: "2027-01-04", ownerId: "502" });
    expect(props("248311576", "tasks", t.taskId).hubspot_owner_id).toBe("502");
    const c = await svc.createRecord("ccusa", "ccusa", "contacts", { email: "p@acme.com", hubspot_owner_id: "502" });
    expect(props("248311576", "contacts", c.record.id).hubspot_owner_id).toBe("502");
  });

  it("leaves an existing record's owner alone", async () => {
    hs.store("248311576", "contacts").set("9", { id: "9", properties: { email: "p@acme.com", hubspot_owner_id: "501" } });
    await svc.createRecord("ccusa", "ccusa", "contacts", { email: "p@acme.com" });
    expect(props("248311576", "contacts", "9").hubspot_owner_id).toBe("501");
  });

  it("sets no owner in portals without a default", async () => {
    const t = await svc.createTask("sqg", "sqg", { subject: "x", dueDate: "2027-01-04" });
    expect(t.ownerId).toBeNull();
    expect(props("222", "tasks", t.taskId)).not.toHaveProperty("hubspot_owner_id");
    const c = await svc.createRecord("sqg", "sqg", "contacts", { email: "p@acme.com" });
    expect(props("222", "contacts", c.record.id)).not.toHaveProperty("hubspot_owner_id");
  });

  it("reassigns a task without touching anything else, and refuses a bad owner ID", async () => {
    const t = await svc.createTask("sqg", "sqg", { subject: "x", dueDate: "2027-01-04" });
    const u = await svc.updateTask("sqg", "sqg", t.taskId, { ownerId: "501" });
    expect(u.changes).toEqual([{ property: "hubspot_owner_id", before: null, after: "501" }]);
    await expect(svc.updateTask("sqg", "sqg", t.taskId, { ownerId: "dani" })).rejects.toThrow(/not a valid/);
    await expect(svc.createTask("sqg", "sqg", { subject: "x", dueDate: "2027-01-04", ownerId: "" })).rejects.toThrow(/not a valid/);
  });
});

describe("create_task type, time and links (OPS-50)", () => {
  const seed = () => {
    hs.store("246454273", "contacts").set("55", { id: "55", properties: { email: "p@acme.com" } });
    hs.store("246454273", "deals").set("66", { id: "66", properties: { dealname: "D" } });
  };
  const linksOf = (taskId: string) => hs.assoc.filter((a) => a.from === "tasks" && a.fromId === taskId).map((a) => [a.to, a.toId]);

  it("sets type, owner and time of day, and links a deal and a contact", async () => {
    seed();
    const t = await svc.createTask("newdawn", "newdawn", {
      subject: "Move policy", dueDate: "2026-12-30T10:00:00-05:00", taskType: "CALL", ownerId: "501",
      related: [{ type: "deals", id: "66" }, { type: "contacts", id: "55" }],
    });
    expect(hs.store("246454273", "tasks").get(t.taskId)!.properties).toMatchObject({ hs_task_type: "CALL", hubspot_owner_id: "501", hs_timestamp: "2026-12-30T15:00:00.000Z" });
    expect(linksOf(t.taskId)).toEqual([["deals", "66"], ["contacts", "55"]]);
    expect(t.linkedTo.map((l) => l.id)).toEqual(["66", "55"]);
  });

  it("keeps the old inputs and defaults, and links a repeated record once", async () => {
    seed();
    const a = await svc.createTask("newdawn", "newdawn", { subject: "x", dueDate: "2026-12-30", relatedType: "contacts", relatedId: "55" });
    expect(hs.store("246454273", "tasks").get(a.taskId)!.properties.hs_task_type).toBe("TODO");
    expect(linksOf(a.taskId)).toEqual([["contacts", "55"]]);
    const b = await svc.createTask("newdawn", "newdawn", { subject: "x", dueDate: "2026-12-30", relatedType: "contacts", relatedId: "55", related: [{ type: "contacts", id: "55" }] });
    expect(linksOf(b.taskId)).toEqual([["contacts", "55"]]);
  });

  it("creates nothing when any linked record is blocked, missing or unconfirmed", async () => {
    seed();
    hs.store("246454273", "contacts").set("77", { id: "77", properties: { email: "x@hologic.com" } });
    const make = (id: string, confirm = "newdawn") => svc.createTask("newdawn", confirm, { subject: "x", dueDate: "2026-12-30", related: [{ type: "deals", id: "66" }, { type: "contacts", id }] });
    await expect(make("77")).rejects.toThrow(/blocked/);
    await expect(make("999")).rejects.toThrow(/different portal/);
    await expect(make("55", "sqg")).rejects.toThrow(/confirm_portal/);
    expect(hs.store("246454273", "tasks").size).toBe(0);
  });

  it("reports a failed link without hiding that the task exists", async () => {
    seed();
    const flaky = new Service((async (url: any, init: any) =>
      init?.method === "PUT" && String(url).includes("/deals/") ? new Response(JSON.stringify({ message: "nope" }), { status: 400 }) : hs.fetchImpl(url, init)) as typeof fetch);
    const t = await flaky.createTask("newdawn", "newdawn", { subject: "x", dueDate: "2026-12-30", related: [{ type: "deals", id: "66" }, { type: "contacts", id: "55" }] });
    expect(t.linkedTo.map((l) => l.id)).toEqual(["55"]);
    expect(t.linkErrors![0]).toMatchObject({ id: "66", error: expect.stringMatching(/nope/) });
    expect(t.warning).toMatch(/Do not create it again/);
  });
});

describe("calls and meetings (read-only, OPS-49)", () => {
  const ND = "246454273";
  const DAY = 24 * 60 * 60 * 1000;
  const NOW = Date.parse("2026-12-09T23:00:00Z");
  const seed = () => {
    const calls = hs.store(ND, "calls");
    calls.set("901", { id: "901", properties: { hs_timestamp: String(NOW - 2 * DAY), hs_createdate: String(NOW - 2 * DAY), hs_call_disposition: "f240bbac-87c9-4f6e-bf70-924b57d47db7", hs_call_body: "Talked about Medicare options", hs_call_direction: "OUTBOUND", hs_call_status: "COMPLETED", hs_call_to_number: "+18045550101", hs_call_from_number: "+18049153005" } });
    calls.set("902", { id: "902", properties: { hs_timestamp: String(NOW - 10 * DAY), hs_createdate: String(NOW - 10 * DAY), hs_call_direction: "INBOUND", hs_call_status: "COMPLETED" } });
    hs.store(ND, "meetings").set("801", { id: "801", properties: { hs_meeting_title: "Plan review", hs_meeting_start_time: "2026-12-11T15:00:00Z", hs_meeting_outcome: "SCHEDULED", hs_meeting_source: "MEETINGS_PUBLIC", hs_meeting_location: "Phone" } });
    hs.store(ND, "contacts").set("55", { id: "55", properties: { email: "client@example.com", firstname: "Pat" } });
    hs.assoc.push({ hub: ND, from: "calls", fromId: "901", to: "contacts", toId: "55" });
    hs.assoc.push({ hub: ND, from: "meetings", fromId: "801", to: "contacts", toId: "55" });
  };
  const writes = () => hs.calls.filter((c) => c.method !== "GET" && !c.path.endsWith("/search") && !c.path.endsWith("/batch/read"));

  it("searches calls in a time window and returns the fields the call sync needs", async () => {
    seed();
    const r = await svc.search("newdawn", "calls", { filters: [{ property: "hs_timestamp", operator: "GTE", value: String(NOW - 7 * DAY) }] });
    expect(r.tag).toBe("[portal: newdawn — New Dawn Insurance Agency]");
    expect(r.results.map((x) => x.id)).toEqual(["901"]);
    expect(r.results[0].properties).toMatchObject({
      hs_call_disposition: "f240bbac-87c9-4f6e-bf70-924b57d47db7",
      hs_call_body: "Talked about Medicare options",
      hs_call_direction: "OUTBOUND",
      hs_call_status: "COMPLETED",
      hs_call_to_number: "+18045550101",
      hs_call_from_number: "+18049153005",
    });
    expect(writes()).toHaveLength(0);
  });

  it("asks HubSpot for every default call and meeting property", async () => {
    const sent: any[] = [];
    const inner = hs.fetchImpl;
    const spy = (async (u: any, i: any) => {
      if (String(u).endsWith("/search")) sent.push(JSON.parse(String(i.body)));
      return inner(u, i);
    }) as typeof fetch;
    const s2 = new Service(spy);
    await s2.search("newdawn", "calls", {});
    await s2.search("newdawn", "meetings", {});
    expect(sent[0].properties).toEqual(expect.arrayContaining(["hs_call_disposition", "hs_call_body", "hs_timestamp", "hs_createdate", "hs_call_direction", "hs_call_status", "hs_call_to_number", "hs_call_from_number"]));
    expect(sent[1].properties).toEqual(expect.arrayContaining(["hs_meeting_title", "hs_meeting_start_time", "hs_meeting_outcome", "hs_meeting_source", "hs_meeting_location"]));
  });

  it("searches meetings by start time", async () => {
    seed();
    const r = await svc.search("newdawn", "meetings", { filters: [{ property: "hs_meeting_start_time", operator: "GTE", value: "2026-12-10T00:00:00Z" }] });
    expect(r.results.map((x) => x.id)).toEqual(["801"]);
    expect(r.results[0].properties).toMatchObject({ hs_meeting_title: "Plan review", hs_meeting_outcome: "SCHEDULED", hs_meeting_source: "MEETINGS_PUBLIC", hs_meeting_location: "Phone" });
  });

  it("gets a contact's calls and meetings, and a call's contacts", async () => {
    seed();
    const c = await svc.getRecord("newdawn", "contacts", "55", undefined, ["calls", "meetings"]);
    expect((c as any).record.associations.calls.results.map((x: any) => x.id)).toEqual(["901"]);
    expect((c as any).record.associations.meetings.results.map((x: any) => x.id)).toEqual(["801"]);
    const call = await svc.getRecord("newdawn", "calls", "901", undefined, ["contacts"]);
    expect((call as any).found).toBe(true);
    expect((call as any).record.properties.hs_call_direction).toBe("OUTBOUND");
    expect((call as any).record.associations.contacts.results.map((x: any) => x.id)).toEqual(["55"]);
    expect(writes()).toHaveLength(0);
  });

  it("does not see another portal's calls", async () => {
    seed(); // seeded in newdawn only
    const r = await svc.search("sqg", "calls", {});
    expect(r.total).toBe(0);
    const g = await svc.getRecord("sqg", "calls", "901");
    expect((g as any).found).toBe(false);
  });

  it("lists call properties with disposition labels", async () => {
    hs.props(ND, "calls").set("hs_call_disposition", {
      name: "hs_call_disposition",
      label: "Call outcome",
      type: "enumeration",
      fieldType: "select",
      options: [
        { label: "Connected", value: "f240bbac-87c9-4f6e-bf70-924b57d47db7" },
        { label: "No answer", value: "73a0d17f-1163-4015-bdd5-ec830791da20" },
      ],
    });
    hs.props(ND, "calls").set("hs_call_direction", { name: "hs_call_direction", label: "Call direction", type: "enumeration", fieldType: "select", options: [{ label: "INBOUND", value: "INBOUND" }] });
    const r = await svc.listProperties("newdawn", "calls", "disposition");
    expect(r.properties).toEqual([
      {
        name: "hs_call_disposition",
        label: "Call outcome",
        type: "enumeration",
        fieldType: "select",
        options: ["f240bbac-87c9-4f6e-bf70-924b57d47db7", "73a0d17f-1163-4015-bdd5-ec830791da20"],
        optionLabels: { "f240bbac-87c9-4f6e-bf70-924b57d47db7": "Connected", "73a0d17f-1163-4015-bdd5-ec830791da20": "No answer" },
      },
    ]);
    // No optionLabels when every label equals its value (keeps existing output unchanged).
    const d = await svc.listProperties("newdawn", "calls", "direction");
    expect(d.properties[0]).not.toHaveProperty("optionLabels");
  });

  it("fills hs_call_disposition labels from HubSpot's call outcome list when the property has no options", async () => {
    hs.props(ND, "calls").set("hs_call_disposition", { name: "hs_call_disposition", label: "Call outcome", type: "enumeration", fieldType: "select", options: [] });
    hs.dispositions.set(ND, [
      { id: "f240bbac-87c9-4f6e-bf70-924b57d47db7", label: "Connected" },
      { id: "73a0d17f-1163-4015-bdd5-ec830791da20", label: "No answer" },
      { id: "old-guid", label: "Retired", deleted: true },
    ]);
    const r = await svc.listProperties("newdawn", "calls", "disposition");
    expect(r.properties[0].optionLabels).toEqual({ "f240bbac-87c9-4f6e-bf70-924b57d47db7": "Connected", "73a0d17f-1163-4015-bdd5-ec830791da20": "No answer" });
    expect(r).not.toHaveProperty("note");
    expect(writes()).toHaveLength(0);
  });

  it("still lists call properties, with a note, when the outcome list can't be read", async () => {
    hs.props(ND, "calls").set("hs_call_disposition", { name: "hs_call_disposition", label: "Call outcome", type: "enumeration", fieldType: "select" });
    const r = await svc.listProperties("newdawn", "calls", "disposition");
    expect(r.properties[0].name).toBe("hs_call_disposition");
    expect((r as any).note).toMatch(/Could not load call outcome labels.*403/);
  });

  it("stays read-only: no write tool accepts calls or meetings", () => {
    expect(READ_TYPES).toEqual(expect.arrayContaining(["calls", "meetings"]));
    for (const t of ["calls", "meetings"]) {
      expect(WRITE_TYPES as readonly string[]).not.toContain(t);
      expect(ASSOC_TYPES as readonly string[]).not.toContain(t);
    }
  });
});
