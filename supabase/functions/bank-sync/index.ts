// bank-sync: talks to Enable Banking (Revolut, read-only) and fills the review inbox.
// Actions: connect | finish | sync | disconnect.  Spec: docs/superpowers/specs/2026-12-02-revolut-sync-design.md
//
// Auth: either `x-cron-secret: <CRON_SECRET>` (sync every connection) or the user's
// Supabase JWT in `Authorization` (act for that user only). verify_jwt is off in
// config.toml because cron calls carry no JWT.
import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";

import {
  classify,
  IMPORT_PENDING,
  syncDateFrom,
  toInboxRow,
  type EbTransaction,
  type InboxInsert,
} from "../_shared/bank-rules.ts";
import { signEbJwt } from "../_shared/eb-jwt.ts";

const EB_API = "https://api.enablebanking.com";
const ASPSP = { name: "Revolut", country: "LT" };
const APP_ID = Deno.env.get("ENABLEBANKING_APP_ID") ?? "";
const PRIVATE_KEY = Deno.env.get("ENABLEBANKING_PRIVATE_KEY") ?? "";
const CRON_SECRET = Deno.env.get("CRON_SECRET") ?? "";

const admin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });

class EbError extends Error {
  constructor(
    public status: number,
    body: string,
  ) {
    super(`Enable Banking ${status}: ${body.slice(0, 300)}`);
  }
}

/** Headers that tell the bank the user is present (not counted against background limits). */
type PsuHeaders = Record<string, string>;

function psuHeadersFrom(req: Request): PsuHeaders {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const ua = req.headers.get("user-agent");
  const h: PsuHeaders = {};
  if (ip) h["Psu-Ip-Address"] = ip;
  if (ua) h["Psu-User-Agent"] = ua;
  return h;
}

async function eb(method: string, path: string, body?: unknown, extra: PsuHeaders = {}) {
  const token = await signEbJwt(APP_ID, PRIVATE_KEY, Math.floor(Date.now() / 1000));
  const res = await fetch(EB_API + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new EbError(res.status, text);
  return text ? JSON.parse(text) : {};
}

const todayIso = () => new Date().toISOString().slice(0, 10);

// ---------- rates ----------

async function fetchRate(currency: string, date: string): Promise<number | null> {
  if (currency === "EUR") return 1;
  try {
    const res = await fetch(
      `https://api.frankfurter.dev/v1/${date}?base=${encodeURIComponent(currency)}&symbols=EUR`,
    );
    if (!res.ok) return null;
    const data = await res.json();
    const rate = Number(data?.rates?.EUR);
    return rate > 0 ? rate : null;
  } catch {
    return null;
  }
}

// ---------- sync ----------

type ConnectionRow = {
  id: string;
  user_id: string;
  session_id: string;
  accounts: string[];
  valid_until: string;
  sync_from: string;
};

async function fetchAccountTransactions(uid: string, dateFrom: string, psu: PsuHeaders) {
  const all: EbTransaction[] = [];
  let continuation: string | undefined;
  do {
    const q = new URLSearchParams({ date_from: dateFrom });
    if (continuation) q.set("continuation_key", continuation);
    const page = await eb("GET", `/accounts/${uid}/transactions?${q}`, undefined, psu);
    all.push(...(page.transactions ?? []));
    continuation = page.continuation_key ?? undefined;
  } while (continuation);
  return all;
}

async function syncConnection(conn: ConnectionRow, psu: PsuHeaders): Promise<number> {
  if (new Date(conn.valid_until).getTime() < Date.now()) {
    await admin.from("bank_connections").update({ status: "expired" }).eq("id", conn.id);
    return 0;
  }

  try {
    const { data: latest } = await admin
      .from("bank_transactions")
      .select("paid_on")
      .eq("user_id", conn.user_id)
      .order("paid_on", { ascending: false })
      .limit(1)
      .maybeSingle();
    const dateFrom = syncDateFrom(conn.sync_from, latest?.paid_on ?? null);

    const rates = new Map<string, number | null>();
    const rows: (InboxInsert & { user_id: string; connection_id: string })[] = [];

    for (const uid of conn.accounts) {
      for (const t of await fetchAccountTransactions(uid, dateFrom, psu)) {
        if (t.booking_date < conn.sync_from) continue;
        if (t.status === "PDNG" && !IMPORT_PENDING) continue;
        if (!classify(t)) continue;
        const key = `${t.transaction_amount.currency}:${t.booking_date}`;
        if (!rates.has(key)) {
          rates.set(key, await fetchRate(t.transaction_amount.currency, t.booking_date));
        }
        const row = toInboxRow(t, rates.get(key) ?? null, { importPending: IMPORT_PENDING });
        if (row) rows.push({ ...row, user_id: conn.user_id, connection_id: conn.id });
      }
    }

    let inserted = 0;
    if (rows.length) {
      const { data, error } = await admin
        .from("bank_transactions")
        .upsert(rows, { onConflict: "user_id,external_id", ignoreDuplicates: true })
        .select("id");
      if (error) throw error;
      inserted = data?.length ?? 0;
    }

    if (IMPORT_PENDING) {
      // A payment imported while pending: refresh it once booked, if still unreviewed.
      for (const r of rows.filter((r) => r.bank_status === "BOOK")) {
        await admin
          .from("bank_transactions")
          .update({
            bank_status: "BOOK",
            amount: r.amount,
            original_amount: r.original_amount,
            rate: r.rate,
            paid_on: r.paid_on,
            raw: r.raw,
          })
          .eq("user_id", conn.user_id)
          .eq("external_id", r.external_id)
          .eq("status", "pending")
          .eq("bank_status", "PDNG");
      }
    }

    await admin
      .from("bank_connections")
      .update({ status: "active", last_synced_at: new Date().toISOString(), last_error: null })
      .eq("id", conn.id);
    return inserted;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const expired =
      e instanceof EbError &&
      (e.status === 401 || e.status === 403 || /session|expired|consent/i.test(message));
    await admin
      .from("bank_connections")
      .update(expired ? { status: "expired" } : { status: "error", last_error: message })
      .eq("id", conn.id);
    throw e;
  }
}

async function loadConnection(userId: string): Promise<ConnectionRow | null> {
  const { data, error } = await admin
    .from("bank_connections")
    .select("id, user_id, session_id, accounts, valid_until, sync_from")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  return data as ConnectionRow | null;
}

// ---------- actions ----------

async function connect(redirectUrl: string, psu: PsuHeaders) {
  const { aspsps } = await eb("GET", `/aspsps?country=${ASPSP.country}&psu_type=personal`);
  const revolut = (aspsps ?? []).find((a: { name: string }) => a.name === ASPSP.name);
  const maxSeconds: number = revolut?.maximum_consent_validity ?? 90 * 86400;
  const validUntil = new Date(Date.now() + (maxSeconds - 3600) * 1000).toISOString();
  const auth = await eb(
    "POST",
    "/auth",
    {
      access: { valid_until: validUntil },
      aspsp: ASPSP,
      state: crypto.randomUUID(),
      redirect_url: redirectUrl,
      psu_type: "personal",
    },
    psu,
  );
  return { ok: true, url: auth.url as string };
}

async function finish(userId: string, code: string, psu: PsuHeaders) {
  const session = await eb("POST", "/sessions", { code }, psu);
  const existing = await loadConnection(userId);
  if (existing && existing.session_id !== session.session_id) {
    await eb("DELETE", `/sessions/${existing.session_id}`).catch(() => undefined);
  }
  const record = {
    user_id: userId,
    session_id: session.session_id as string,
    accounts: (session.accounts ?? []).map((a: { uid: string }) => a.uid),
    valid_until: session.access?.valid_until as string,
    status: "active",
    last_error: null,
    sync_from: existing?.sync_from ?? todayIso(),
  };
  const { error } = await admin.from("bank_connections").upsert(record, { onConflict: "user_id" });
  if (error) throw error;
  const conn = await loadConnection(userId);
  const inserted = conn ? await syncConnection(conn, psu) : 0;
  return { ok: true, inserted };
}

async function disconnect(userId: string) {
  const conn = await loadConnection(userId);
  if (!conn) return { ok: true };
  await eb("DELETE", `/sessions/${conn.session_id}`).catch(() => undefined);
  const { error } = await admin.from("bank_connections").delete().eq("id", conn.id);
  if (error) throw error;
  return { ok: true };
}

async function syncAll() {
  const { data, error } = await admin
    .from("bank_connections")
    .select("id, user_id, session_id, accounts, valid_until, sync_from")
    .neq("status", "expired");
  if (error) throw error;
  let inserted = 0;
  for (const conn of (data ?? []) as ConnectionRow[]) {
    try {
      inserted += await syncConnection(conn, {});
    } catch {
      // status/last_error already recorded on the connection; keep going
    }
  }
  return { ok: true, inserted };
}

async function userIdFrom(req: Request): Promise<string | null> {
  const token = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  return error ? null : (data.user?.id ?? null);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);
  if (!APP_ID || !PRIVATE_KEY) return json({ error: "Bank sync is not configured" }, 500);

  let body: { action?: string; redirect_url?: string; code?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }

  try {
    const cronSecret = req.headers.get("x-cron-secret");
    if (cronSecret) {
      if (!CRON_SECRET || cronSecret !== CRON_SECRET) return json({ error: "Unauthorized" }, 401);
      if (body.action !== "sync") return json({ error: "Cron may only sync" }, 400);
      return json(await syncAll());
    }

    const userId = await userIdFrom(req);
    if (!userId) return json({ error: "Unauthorized" }, 401);
    const psu = psuHeadersFrom(req);

    switch (body.action) {
      case "connect":
        if (!body.redirect_url) return json({ error: "redirect_url is required" }, 400);
        return json(await connect(body.redirect_url, psu));
      case "finish":
        if (!body.code) return json({ error: "code is required" }, 400);
        return json(await finish(userId, body.code, psu));
      case "sync": {
        const conn = await loadConnection(userId);
        if (!conn) return json({ error: "Revolut is not connected" }, 400);
        return json({ ok: true, inserted: await syncConnection(conn, psu) });
      }
      case "disconnect":
        return json(await disconnect(userId));
      default:
        return json({ error: "Unknown action" }, 400);
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return json({ error: message }, e instanceof EbError ? 502 : 500);
  }
});
