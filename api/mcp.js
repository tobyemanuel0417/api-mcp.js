// Read-only Sleeper connector (MCP over HTTP) for Vercel. Save as api/mcp.js. No dependencies.
// Environment variables: SECRET, SLEEPER_USERNAME, LEAGUE_ID
const API = "https://api.sleeper.app/v1";
const env = (k) => process.env[k] ?? "";

async function get(path) {
  const r = await fetch(API + path, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Sleeper returned ${r.status} for ${path}`);
  return r.json();
}

// Cached in memory for 24h. A restarted or additional server instance downloads it again.
let cache, cachedAt = 0;
function players() {
  if (!cache || Date.now() - cachedAt > 864e5) {
    cachedAt = Date.now();
    cache = get("/players/nfl").then((all) => {
      const slim = {};
      for (const [id, p] of Object.entries(all)) {
        slim[id] = { id, name: p.full_name || `${p.first_name} ${p.last_name}`,
          pos: p.position, team: p.team, injury: p.injury_status || undefined };
      }
      return slim;
    }).catch((e) => { cache = undefined; throw e; });
  }
  return cache;
}
const named = (ids, db) => (ids ?? []).map((id) => db[id] ?? { id });

async function teams() {
  const L = env("LEAGUE_ID");
  const [rosters, users, db] = await Promise.all(
    [get(`/league/${L}/rosters`), get(`/league/${L}/users`), players()]);
  return rosters.map((r) => {
    const u = users.find((x) => x.user_id === r.owner_id);
    return { roster_id: r.roster_id, owner_ids: [r.owner_id, ...(r.co_owners ?? [])],
      manager: u?.display_name, team_name: u?.metadata?.team_name, record: r.settings,
      starters: named(r.starters, db),
      bench_and_reserve: named((r.players ?? []).filter((p) => !r.starters?.includes(p)), db),
      injured_reserve: named(r.reserve, db) };
  });
}
async function week(w) {
  const n = w ?? (await get("/state/nfl")).week;
  if (!Number.isInteger(n) || n < 1 || n > 18) throw new Error("week must be 1-18");
  return n;
}

const weekArg = { week: { type: "integer", minimum: 1, maximum: 18, description: "Defaults to current week" } };
const TOOLS = {
  get_league: ["League settings, scoring, roster slots, and current NFL week", {},
    async () => ({ league: await get(`/league/${env("LEAGUE_ID")}`), nfl_state: await get("/state/nfl") })],
  get_my_roster: ["My roster, starters and record", {}, async () => {
    const me = await get(`/user/${encodeURIComponent(env("SLEEPER_USERNAME"))}`);
    const mine = (await teams()).find((t) => t.owner_ids.includes(me?.user_id));
    if (!mine) throw new Error("No roster found. Check SLEEPER_USERNAME and LEAGUE_ID.");
    return mine;
  }],
  get_league_rosters: ["Every team's roster and record", {}, () => teams()],
  get_matchups: ["Matchups and points for a week; teams sharing a matchup_id play each other", weekArg,
    async (a) => {
      const n = await week(a.week);
      const [m, t, db] = await Promise.all(
        [get(`/league/${env("LEAGUE_ID")}/matchups/${n}`), teams(), players()]);
      return { week: n, matchups: m.map((x) => ({ matchup_id: x.matchup_id, roster_id: x.roster_id,
        manager: t.find((y) => y.roster_id === x.roster_id)?.manager, points: x.points,
        starters: named(x.starters, db).map((p) => ({ ...p, points: x.players_points?.[p.id] })) })) };
    }],
  get_transactions: ["Trades, waivers and free-agent moves for a week", weekArg, async (a) => {
    const n = await week(a.week);
    const [tx, db] = await Promise.all([get(`/league/${env("LEAGUE_ID")}/transactions/${n}`), players()]);
    const move = (o) => Object.entries(o ?? {}).map(([id, roster_id]) => ({ player: db[id] ?? { id }, roster_id }));
    return tx.map((x) => ({ ...x, adds: move(x.adds), drops: move(x.drops) }));
  }],
  get_trending_adds: ["Most-added players in the last 24h (data from Sleeper), flagged if rostered in my league", {},
    async () => {
      const [tr, t, db] = await Promise.all(
        [get("/players/nfl/trending/add?lookback_hours=24&limit=50"), teams(), players()]);
      const taken = new Set(t.flatMap((x) => [...x.starters, ...x.bench_and_reserve, ...x.injured_reserve].map((p) => p.id)));
      return tr.map((x) => ({ ...(db[x.player_id] ?? { id: x.player_id }), adds: x.count, rostered: taken.has(x.player_id) }));
    }],
  lookup_player: ["Find players by name",
    { name: { type: "string", minLength: 3 } },
    async (a) => {
      const q = String(a.name ?? "").trim().toLowerCase();
      if (q.length < 3) throw new Error("name needs at least 3 characters");
      return Object.values(await players()).filter((p) => p.name.toLowerCase().includes(q)).slice(0, 20);
    }],
};

async function handle(req) {
  const secret = env("SECRET");
  if (secret.length < 24 || new URL(req.url, "https://localhost").searchParams.get("key") !== secret) {
return new Response(!secret ? "No SECRET" : secret.length < 24 ? "SECRET too short" : "Key does not match", { status: 404 });
  }
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  let msg;
  try { msg = await req.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
  if (msg?.id === undefined) return new Response(null, { status: 202 });
  const ok = (result) => Response.json({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => Response.json({ jsonrpc: "2.0", id: msg.id, error: { code, message } });

  if (msg.method === "initialize") {
    const known = ["2025-03-26", "2025-06-18", "2025-11-25"];
    const asked = msg.params?.protocolVersion;
    return ok({ protocolVersion: known.includes(asked) ? asked : "2025-06-18",
      capabilities: { tools: {} }, serverInfo: { name: "sleeper-readonly", version: "1.0.0" } });
  }
  if (msg.method === "ping") return ok({});
  if (msg.method === "tools/list") {
    return ok({ tools: Object.entries(TOOLS).map(([name, [description, properties]]) => ({
      name, description, annotations: { readOnlyHint: true },
      inputSchema: { type: "object", properties, required: name === "lookup_player" ? ["name"] : [] } })) });
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    if (!Object.hasOwn(TOOLS, name)) return fail(-32602, "Unknown tool");
    try {
      const data = await TOOLS[name][2](msg.params.arguments ?? {});
      return ok({ content: [{ type: "text", text: JSON.stringify(data) }] });
    } catch (e) {
      return ok({ content: [{ type: "text", text: e.message }], isError: true });
    }
  }
  return fail(-32601, "Method not found");
}
export default { fetch: handle };
