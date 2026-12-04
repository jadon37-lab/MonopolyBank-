import { getStore } from "@netlify/blobs";

export const config = { path: "/api/*" };

const store = () => getStore({ name: "games", consistency: "strong" });
const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const AVATARS = ["top_hat", "race_car", "dog", "ship", "thimble", "boot", "wheelbarrow", "iron", "cat"];
const COLORS = ["red", "blue", "green", "amber", "magenta", "navy"];
const MAX_PLAYERS = 8;
const MAX_AMOUNT = 1e9;
const NO_TOKEN_CHANCE = 0.05;       // chance of the gold "No token!" section on any spin
const NO_TOKEN_MS = 15 * 60 * 1000; // length of the shared countdown it starts
const START_TOKENS = 2; // spin tokens every player starts with (1 is used per spin)

// Eight equal sections, alternating red / green. "fine" sections are paid into the Free Parking pot,
// JACKPOT collects the whole pot, the rest are physical-board prizes (recorded in the spin history).
const WHEEL = [
  { label: "-100$", kind: "fine", amount: 100 },
  { label: "Deal Mobile", kind: "prize" },
  { label: "-200$", kind: "fine", amount: 200 },
  { label: "FREE HOUSE", kind: "prize" },
  { label: "-150$", kind: "fine", amount: 150 },
  { label: "BUY ANY 1", kind: "prize" },
  { label: "-50$", kind: "fine", amount: 50 },
  { label: "JACKPOT", kind: "jackpot" },
  { label: "No token!", kind: "notoken" }, // gold section, sits between JACKPOT and -100$
];

const json = (d, s = 200, h = {}) =>
  new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store", ...h } });
const err = (e, s = 400) => json({ error: e }, s);
const rnd = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => A[b % A.length]).join("");
const cookie = (v) => `mbb=${v}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=86400`;

const meOf = (g, sc, st) => (sc === g.code ? g.players.find((x) => x.token === st) : undefined);
// Older saved games may lack the newer fields.
const fix = (g) => {
  g.tx ||= []; g.spins ||= []; g.parking ||= 0; g.seq ||= 0; g.winner ||= null; g.noToken ??= null;
  g.players.forEach((p) => { p.bankrupt ||= false; p.tokens ??= START_TOKENS; });
  return g;
};
const log = (g, o) => {
  g.tx.push({ id: ++g.seq, t: Date.now(), ...o });
  if (g.tx.length > 200) g.tx.splice(0, g.tx.length - 200);
};
const view = (g, m) => {
  fix(g);
  return {
    gameId: g.code, status: g.status, startingBalance: g.startingBalance, hostId: g.hostId, you: m?.id ?? null,
    parking: g.parking, winner: g.winner, noToken: g.noToken, now: Date.now(),
    players: g.players.map(({ id, name, avatar, color, balance, bankrupt, tokens }) => ({ id, name, avatar, color, balance, bankrupt, tokens })),
    tx: g.tx.slice(-80),
    spins: g.spins.slice(-20),
  };
};
const clean = (b) => {
  const name = String(b.name ?? "").trim().slice(0, 24);
  if (!name || !AVATARS.includes(b.avatar) || !COLORS.includes(b.color)) return null;
  return { name, avatar: b.avatar, color: b.color };
};
const newPlayer = (c, balance) => ({ id: rnd(8), token: rnd(24), ...c, balance, tokens: START_TOKENS });

async function load(code) {
  const r = await store().getWithMetadata(code, { type: "json" });
  return r ? { g: r.data, etag: r.etag } : null;
}
// Read, change, write back only if nobody else changed it meanwhile; retry on conflict.
async function mutate(code, fn) {
  for (let i = 0; i < 5; i++) {
    const r = await load(code);
    if (!r) return err("GAME_NOT_FOUND", 404);
    const [save, res] = fn(r.g);
    if (!save) return res;
    const w = await store().setJSON(code, r.g, { onlyIfMatch: r.etag });
    if (w?.modified !== false) return res;
  }
  return err("INTERNAL_ERROR", 500);
}

async function create(b) {
  const c = clean({ ...b, name: b.hostName });
  const sb = Number(b.startingBalance);
  if (!c || !Number.isSafeInteger(sb) || sb < 0 || sb > 1e9) return err("INVALID_INPUT");
  let code;
  for (let i = 0; i < 8; i++) {
    const k = rnd(6);
    if (!(await store().get(k))) { code = k; break; }
  }
  if (!code) return err("INTERNAL_ERROR", 500);
  const pl = newPlayer(c, sb);
  await store().setJSON(code, { code, status: "lobby", hostId: pl.id, startingBalance: sb, players: [pl] }, { onlyIfNew: true });
  return json({ gameId: code }, 200, { "set-cookie": cookie(`${code}.${pl.token}`) });
}

export default async (req) => {
  const p = new URL(req.url).pathname.replace(/^\/api\/v1\/?/, "").split("/").filter(Boolean);
  const post = req.method === "POST";
  const body = post ? await req.json().catch(() => ({})) : {};
  const ck = (/(?:^|;\s*)mbb=([^;]+)/.exec(req.headers.get("cookie") || "") || [])[1];
  const [sc, st] = ck ? ck.split(".") : [];

  if (p[0] === "session") {
    if (!sc) return err("SESSION_EXPIRED", 401);
    const r = await load(sc);
    return r && meOf(r.g, sc, st) ? json({ gameId: sc, status: r.g.status }) : err("SESSION_EXPIRED", 401);
  }
  if (p[0] !== "games") return err("INVALID_INPUT", 404);
  if (post && p.length === 1) return create(body);

  const code = (p[1] || "").toUpperCase();
  if (!/^[A-HJ-NP-Z2-9]{6}$/.test(code)) return err("GAME_NOT_FOUND", 404);

  if (!post && p.length === 2) {
    const r = await load(code);
    return r ? json(view(r.g, meOf(r.g, sc, st))) : err("GAME_NOT_FOUND", 404);
  }
  if (post && p[2] === "join") {
    const c = clean(body);
    if (!c) return err("INVALID_INPUT");
    return mutate(code, (g) => {
      const m = meOf(g, sc, st);
      if (m) return [0, json({ gameId: code })];
      if (g.status !== "lobby") return [0, err("GAME_NOT_ACTIVE", 409)];
      if (g.players.length >= MAX_PLAYERS) return [0, err("FORBIDDEN", 403)];
      if (g.players.some((x) => x.name.toLowerCase() === c.name.toLowerCase())) return [0, err("NAME_TAKEN", 409)];
      if (g.players.some((x) => x.avatar === c.avatar)) return [0, err("AVATAR_TAKEN", 409)];
      const pl = newPlayer(c, g.startingBalance);
      g.players.push(pl);
      return [1, json({ gameId: code }, 200, { "set-cookie": cookie(`${code}.${pl.token}`) })];
    });
  }
  if (post && p[2] === "start") {
    return mutate(code, (g) => {
      const m = meOf(g, sc, st);
      if (!m || m.id !== g.hostId) return [0, err("FORBIDDEN", 403)];
      if (g.status !== "lobby" || g.players.length < 2) return [0, err("INVALID_INPUT")];
      g.status = "active";
      return [1, json({ ok: true })];
    });
  }
  // ---- Banking actions (all require an active game and a non-bankrupt player)
  const act = (fn) => mutate(code, (g) => {
    fix(g);
    const m = meOf(g, sc, st);
    if (!m) return [0, err("FORBIDDEN", 403)];
    if (g.status !== "active") return [0, err("GAME_NOT_ACTIVE", 409)];
    if (m.bankrupt) return [0, err("BANKRUPT", 403)];
    return fn(g, m);
  });
  const amountOf = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 && n <= MAX_AMOUNT ? n : 0; };

  if (post && p[2] === "pay") {
    const amt = amountOf(body.amount), to = String(body.to ?? "");
    if (!amt) return err("INVALID_INPUT");
    return act((g, m) => {
      const target = g.players.find((x) => x.id === to);
      if (to !== "bank" && to !== "parking" && !target) return [0, err("INVALID_INPUT")];
      if (target && (target.id === m.id || target.bankrupt)) return [0, err("INVALID_INPUT")];
      if (m.balance < amt) return [0, err("INSUFFICIENT_FUNDS", 409)];
      m.balance -= amt;
      if (target) { target.balance += amt; log(g, { type: "pay", from: m.id, to: target.id, amount: amt }); }
      else if (to === "parking") { g.parking += amt; log(g, { type: "parking_in", from: m.id, to: "parking", amount: amt }); }
      else log(g, { type: "bank_out", from: m.id, to: "bank", amount: amt });
      return [1, json({ ok: true })];
    });
  }
  if (post && p[2] === "bank-send") { // HOST ONLY: the Bank pays money to any player (players can no longer take money from the Bank)
    const amt = amountOf(body.amount), to = String(body.to ?? "");
    if (!amt) return err("INVALID_INPUT");
    return mutate(code, (g) => {
      fix(g);
      const m = meOf(g, sc, st);
      if (!m || m.id !== g.hostId) return [0, err("FORBIDDEN", 403)];
      if (g.status !== "active") return [0, err("GAME_NOT_ACTIVE", 409)];
      const t = g.players.find((x) => x.id === to);
      if (!t || t.bankrupt) return [0, err("INVALID_INPUT")];
      t.balance += amt;
      log(g, { type: "bank_in", from: "bank", to: t.id, amount: amt });
      return [1, json({ ok: true })];
    });
  }
  if (post && p[2] === "spin") {
    return act((g, m) => {
      if (m.tokens < 1) return [0, err("NO_TOKENS", 409)];
      m.tokens -= 1;
      // "No token!" is exactly 5%; the other 8 sections share the remaining 95% equally.
      const NT = WHEEL.length - 1;
      const roll = crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
      const index = roll < NO_TOKEN_CHANCE ? NT : crypto.getRandomValues(new Uint8Array(1))[0] % NT; // 256 % 8 == 0 -> unbiased
      const w = WHEEL[index];
      let delta = 0;
      if (w.kind === "fine") {
        const pay = Math.min(m.balance, w.amount);
        if (pay > 0) { m.balance -= pay; g.parking += pay; delta = -pay; log(g, { type: "fine", from: m.id, to: "parking", amount: pay, note: w.label }); }
      } else if (w.kind === "jackpot") {
        const pot = g.parking;
        if (pot > 0) { m.balance += pot; g.parking = 0; delta = pot; log(g, { type: "jackpot", from: "parking", to: m.id, amount: pot }); }
      }
      if (w.kind === "notoken") g.noToken = { id: ++g.seq, by: m.id, start: Date.now(), end: Date.now() + NO_TOKEN_MS }; // a new one restarts the 15 minutes
      const spin = { id: ++g.seq, t: Date.now(), playerId: m.id, index, label: w.label, delta };
      g.spins.push(spin);
      if (g.spins.length > 50) g.spins.splice(0, g.spins.length - 50);
      return [1, json({ spin })];
    });
  }
  if (post && p[2] === "tokens") { // host only: give spin tokens to any player
    const n = Number(body.amount), to = String(body.to ?? "");
    if (!Number.isSafeInteger(n) || n < 1 || n > 100) return err("INVALID_INPUT");
    return mutate(code, (g) => {
      fix(g);
      const m = meOf(g, sc, st);
      if (!m || m.id !== g.hostId) return [0, err("FORBIDDEN", 403)];
      if (g.status !== "active") return [0, err("GAME_NOT_ACTIVE", 409)];
      const t = g.players.find((x) => x.id === to);
      if (!t || t.bankrupt) return [0, err("INVALID_INPUT")];
      t.tokens += n;
      log(g, { type: "tokens", from: m.id, to: t.id, amount: n });
      return [1, json({ ok: true })];
    });
  }
  if (post && p[2] === "parking") { // host only: award the whole Free Parking pot to a player
    const to = String(body.to ?? "");
    return mutate(code, (g) => {
      fix(g);
      const m = meOf(g, sc, st);
      if (!m || m.id !== g.hostId) return [0, err("FORBIDDEN", 403)];
      if (g.status !== "active") return [0, err("GAME_NOT_ACTIVE", 409)];
      const t = g.players.find((x) => x.id === to);
      if (!t || t.bankrupt) return [0, err("INVALID_INPUT")];
      if (g.parking <= 0) return [0, err("EMPTY_POT", 409)];
      const amt = g.parking;
      t.balance += amt; g.parking = 0;
      log(g, { type: "parking_award", from: "parking", to: t.id, amount: amt });
      return [1, json({ ok: true })];
    });
  }
  if (post && p[2] === "bankrupt") {
    const to = String(body.to ?? "");
    return act((g, m) => {
      const r = g.players.find((x) => x.id === to);
      if (!r || r.id === m.id || r.bankrupt) return [0, err("INVALID_INPUT")];
      const amt = m.balance;
      r.balance += amt; m.balance = 0; m.bankrupt = true;
      log(g, { type: "bankrupt", from: m.id, to: r.id, amount: amt });
      const alive = g.players.filter((x) => !x.bankrupt);
      if (alive.length === 1) { g.status = "finished"; g.winner = alive[0].id; }
      return [1, json({ ok: true })];
    });
  }
  return err("INVALID_INPUT", 404);
};
