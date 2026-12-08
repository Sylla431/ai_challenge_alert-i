/// <reference types="https://esm.sh/@supabase/functions-js/src/edge-runtime.d.ts" />

// Agent Alerte — Alert'I
// Croise signalements SOS récents, capteurs, historique flood_events et prévisions
// de pluie (Open-Meteo) pour calculer un score de risque par localité, puis écrit
// les alertes dans alertes_ia (diffusées en realtime à l'app).
//
// Appels :
//   POST {}                              -> analyse complète, insère les alertes
//   POST { commune, test: true }         -> évalue une localité, n'insère rien
//   POST { dry_run: true }               -> analyse complète sans insertion
// Réservé aux profils admin (JWT Supabase Auth requis).
//
// Secrets optionnels : GEMINI_API_KEY (rédaction des messages), GEMINI_MODEL,
// SOS_WINDOW_HOURS (défaut 72).

import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

type Niveau = "vigilance" | "alerte" | "urgence";

interface RequestBody {
  commune?: string;
  test?: boolean;
  dry_run?: boolean;
}

interface Zone {
  key: string;
  label: string;
  coords: { lat: number; lon: number }[];
  sos: { priorite: string; type: string }[];
  sensorFlags: string[];
  sensorScore: number;
  floodSeverity: number; // 0..1 (historique récent)
  forecastMm: number | null; // pluie prévue sur 48 h
}

interface ZoneResult {
  zone: Zone;
  score: number;
  niveau: Niveau | null;
  nbSos: number;
  nbSosCritiques: number;
  raisons: string[];
}

const SOS_WINDOW_HOURS = Number(Deno.env.get("SOS_WINDOW_HOURS") ?? 72);
const FLOOD_EVENTS_WINDOW_DAYS = 14;
const DEDUP_HOURS = 6;
const MAX_ALERTES = 5;
const DEFAULT_RAIN_ALERT_MM = 50;

const PRIORITE_POIDS: Record<string, number> = {
  faible: 0.05,
  moyenne: 0.1,
  haute: 0.2,
  critique: 0.3,
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const admin = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    );

    // --- Contrôle d'accès : admin uniquement ---
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: userData } = await admin.auth.getUser(token);
    if (!userData?.user) {
      return json({ success: false, error: "Connexion requise" }, 401);
    }
    const { data: profile } = await admin
      .from("profiles")
      .select("role")
      .eq("id", userData.user.id)
      .maybeSingle();
    if (profile?.role !== "admin") {
      return json({ success: false, error: "Réservé aux administrateurs" }, 403);
    }

    const body = await readBody(req);

    // --- Collecte des données ---
    const [zones, contexte] = await collectZones(admin);
    await attachForecast(zones);
    contexte.communes_meteo = [...zones.values()].filter((z) => z.forecastMm !== null).length;

    // --- Mode test : une localité, aucune écriture ---
    if (body.test) {
      const label = (body.commune ?? "").trim() || "Bamako";
      const zone = findZone(zones, label) ?? emptyZone(label);
      const result = scoreZone(zone);
      const niveau: Niveau = result.niveau ?? "vigilance";
      const message = result.niveau
        ? await writeMessage(result, niveau)
        : `[TEST] Aucun risque significatif détecté pour ${zone.label} actuellement. ` +
          `Restez attentifs aux consignes et utilisez l'onglet SOS en cas d'urgence.`;
      return json({
        success: true,
        test: true,
        commune: zone.label,
        niveau: niveau.toUpperCase(),
        message,
        flood_severity: round(result.score),
        nb_sos: result.nbSos,
      });
    }

    // --- Analyse complète ---
    const candidates = [...zones.values()]
      .map(scoreZone)
      .filter((r): r is ZoneResult & { niveau: Niveau } => r.niveau !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_ALERTES);

    const recent = await recentAlertKeys(admin);
    const now = new Date().toISOString();
    const alertes = [];

    for (const r of candidates) {
      const dedupKey = `${normalize(r.zone.label)}|${r.niveau}`;
      if (recent.has(dedupKey)) continue;

      const message = await writeMessage(r, r.niveau);
      const row = {
        commune: r.zone.label,
        niveau: r.niveau,
        message,
        flood_severity: round(r.score),
        nb_sos_critiques: r.nbSosCritiques,
        lu: false,
      };

      if (!body.dry_run) {
        const { error } = await admin.from("alertes_ia").insert(row);
        if (error) {
          console.error("Insertion alertes_ia échouée:", error);
          continue;
        }
      }

      alertes.push({
        commune: row.commune,
        niveau: row.niveau,
        message: row.message,
        flood_severity: row.flood_severity,
        nb_sos: r.nbSos,
        timestamp: now,
      });
    }

    return json({
      success: true,
      alertes_generees: alertes.length,
      alertes,
      contexte,
      ...(body.dry_run ? { dry_run: true } : {}),
    });
  } catch (e) {
    console.error("agent-alerte error:", e);
    return json({
      success: false,
      alertes_generees: 0,
      alertes: [],
      contexte: { flood_events_analyses: 0, sos_recents: 0, communes_meteo: 0 },
      error: String(e),
    }, 500);
  }
});

// ─── Collecte ───────────────────────────────────────────────

async function collectZones(db: SupabaseClient) {
  const zones = new Map<string, Zone>();
  const since = new Date(Date.now() - SOS_WINDOW_HOURS * 3600_000).toISOString();
  const floodSince = new Date(Date.now() - FLOOD_EVENTS_WINDOW_DAYS * 86400_000)
    .toISOString()
    .slice(0, 10);

  const [sosRes, sensorsRes, floodRes] = await Promise.all([
    db.from("sos_signals")
      .select("localite, type_urgence, priorite, statut, latitude, longitude")
      .gte("created_at", since)
      .neq("statut", "resolu"),
    db.from("sensors").select("*"),
    db.from("flood_events")
      .select("commune, quartier, latitude, longitude, flood_severity, event_date")
      .gte("event_date", floodSince),
  ]);

  for (const s of sosRes.data ?? []) {
    const z = getZone(zones, s.localite);
    if (!z) continue;
    z.sos.push({ priorite: s.priorite ?? "moyenne", type: s.type_urgence ?? "autre" });
    pushCoord(z, s.latitude, s.longitude);
  }

  for (const c of sensorsRes.data ?? []) {
    const z = getZone(zones, c.localite ?? c.id);
    if (!z) continue;
    pushCoord(z, c.latitude, c.longitude);

    const fresh = c.timestamp && Date.now() - Date.parse(c.timestamp) < 24 * 3600_000;
    if (!fresh) continue;

    const niveau = c.dernierDonneeCapniveauEau;
    const seuil = c.seuilniveauEau;
    if (niveau != null && seuil != null && niveau >= seuil) {
      z.sensorScore += 0.3;
      z.sensorFlags.push(`niveau d'eau ${niveau} m au-dessus du seuil (${seuil} m) au capteur ${c.id}`);
    }

    const pluie = c.pluviometrieJour;
    const seuilPluie = c.seuilPluviometrie ?? DEFAULT_RAIN_ALERT_MM;
    if (pluie != null && pluie >= seuilPluie) {
      z.sensorScore += 0.2;
      z.sensorFlags.push(`${pluie} mm de pluie mesurés aujourd'hui`);
    } else if (pluie != null && pluie >= 30) {
      z.sensorScore += 0.1;
      z.sensorFlags.push(`${pluie} mm de pluie mesurés aujourd'hui`);
    }
  }

  for (const f of floodRes.data ?? []) {
    const z = getZone(zones, f.quartier ?? f.commune);
    if (!z) continue;
    pushCoord(z, f.latitude, f.longitude);
    z.floodSeverity = Math.max(z.floodSeverity, normalizeSeverity(f.flood_severity));
  }

  const contexte = {
    flood_events_analyses: floodRes.data?.length ?? 0,
    sos_recents: sosRes.data?.length ?? 0,
    communes_meteo: 0,
  };
  return [zones, contexte] as const;
}

// Prévisions de pluie sur 48 h via Open-Meteo (gratuit, sans clé). Non bloquant.
async function attachForecast(zones: Map<string, Zone>) {
  const located = [...zones.values()].filter((z) => z.coords.length > 0).slice(0, 20);
  if (located.length === 0) return;

  const lats = located.map((z) => avg(z.coords.map((c) => c.lat)).toFixed(4));
  const lons = located.map((z) => avg(z.coords.map((c) => c.lon)).toFixed(4));
  const url = "https://api.open-meteo.com/v1/forecast" +
    `?latitude=${lats.join(",")}&longitude=${lons.join(",")}` +
    "&daily=precipitation_sum&forecast_days=2&timezone=Africa%2FBamako";

  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
    const data = await res.json();
    const list = Array.isArray(data) ? data : [data];
    list.forEach((loc, i) => {
      const sums: number[] = loc?.daily?.precipitation_sum ?? [];
      if (located[i] && sums.length) {
        located[i].forecastMm = sums.reduce((a, b) => a + (b ?? 0), 0);
      }
    });
  } catch (e) {
    console.warn("Prévisions météo indisponibles:", e);
  }
}

async function recentAlertKeys(db: SupabaseClient): Promise<Set<string>> {
  const since = new Date(Date.now() - DEDUP_HOURS * 3600_000).toISOString();
  const { data } = await db.from("alertes_ia").select("commune, niveau").gte("created_at", since);
  return new Set((data ?? []).map((a) => `${normalize(a.commune)}|${a.niveau}`));
}

// ─── Scoring ────────────────────────────────────────────────

function scoreZone(zone: Zone): ZoneResult {
  const raisons: string[] = [];

  let sosScore = 0;
  for (const s of zone.sos) {
    const poids = PRIORITE_POIDS[s.priorite] ?? 0.1;
    sosScore += s.type === "inondation" ? poids : poids / 2;
  }
  sosScore = Math.min(sosScore, 0.5);
  const nbSosCritiques = zone.sos.filter((s) => s.priorite === "haute" || s.priorite === "critique").length;
  if (zone.sos.length) {
    raisons.push(
      `${zone.sos.length} signalement(s) citoyen(s) sur ${SOS_WINDOW_HOURS} h` +
        (nbSosCritiques ? ` dont ${nbSosCritiques} prioritaire(s)` : ""),
    );
  }

  raisons.push(...zone.sensorFlags);

  let meteoScore = 0;
  if (zone.forecastMm !== null) {
    if (zone.forecastMm >= 50) meteoScore = 0.25;
    else if (zone.forecastMm >= 30) meteoScore = 0.15;
    else if (zone.forecastMm >= 15) meteoScore = 0.05;
    if (meteoScore) raisons.push(`${Math.round(zone.forecastMm)} mm de pluie prévus sur 48 h`);
  }

  const histScore = zone.floodSeverity * 0.2;
  if (zone.floodSeverity > 0) raisons.push("inondation enregistrée dans la zone ces 14 derniers jours");

  const score = Math.min(1, sosScore + zone.sensorScore + meteoScore + histScore);
  const niveau: Niveau | null = score >= 0.7
    ? "urgence"
    : score >= 0.45
    ? "alerte"
    : score >= 0.25
    ? "vigilance"
    : null;

  return { zone, score, niveau, nbSos: zone.sos.length, nbSosCritiques, raisons };
}

// ─── Rédaction ──────────────────────────────────────────────

const CONSIGNES: Record<Niveau, string> = {
  vigilance: "Restez informés, évitez les bas-fonds et surveillez la montée des eaux.",
  alerte: "Mettez vos documents et biens à l'abri, préparez-vous à évacuer vers un point haut.",
  urgence: "Évacuez immédiatement vers un point haut et contactez la protection civile (18).",
};

async function writeMessage(r: ZoneResult, niveau: Niveau): Promise<string> {
  const fallback = `${niveau.toUpperCase()} inondation — ${r.zone.label} : ` +
    `${r.raisons.join(" ; ") || "conditions à risque"}. ${CONSIGNES[niveau]}`;

  const key = Deno.env.get("GEMINI_API_KEY");
  if (!key) return fallback;

  const model = Deno.env.get("GEMINI_MODEL") ?? "gemini-3.5-flash-lite";
  const prompt =
    `Rédige une alerte inondation pour les habitants de ${r.zone.label} (Bamako, Mali).\n` +
    `Niveau : ${niveau}.\nFaits observés : ${r.raisons.join(" ; ")}.\n` +
    `Consigne obligatoire : ${CONSIGNES[niveau]}\n` +
    `Contraintes : français simple, 2 phrases, 280 caractères maximum, aucun fait inventé, pas d'emoji.`;

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.3, maxOutputTokens: 1024 }, // inclut la réflexion
        }),
        signal: AbortSignal.timeout(15000),
      },
    );
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
    const data = await res.json();
    const parts: { text?: string; thought?: boolean }[] = data?.candidates?.[0]?.content?.parts ?? [];
    const text = parts.filter((p) => !p.thought && p.text).map((p) => p.text).join("").trim();
    return text ? text.slice(0, 400) : fallback;
  } catch (e) {
    console.warn("Gemini indisponible, message par défaut:", e);
    return fallback;
  }
}

// ─── Helpers ────────────────────────────────────────────────

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function readBody(req: Request): Promise<RequestBody> {
  try {
    const text = await req.text();
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

function normalize(value: string): string {
  return value.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ");
}

function getZone(zones: Map<string, Zone>, rawLabel: unknown): Zone | null {
  if (typeof rawLabel !== "string" || !rawLabel.trim()) return null;
  const key = normalize(rawLabel);
  let z = zones.get(key);
  if (!z) {
    z = emptyZone(rawLabel.trim());
    zones.set(key, z);
  }
  return z;
}

function findZone(zones: Map<string, Zone>, label: string): Zone | undefined {
  const target = normalize(label);
  return zones.get(target) ??
    [...zones.values()].find((z) => z.key.includes(target) || target.includes(z.key));
}

function emptyZone(label: string): Zone {
  return {
    key: normalize(label),
    label,
    coords: [],
    sos: [],
    sensorFlags: [],
    sensorScore: 0,
    floodSeverity: 0,
    forecastMm: null,
  };
}

function pushCoord(z: Zone, lat: unknown, lon: unknown) {
  if (typeof lat === "number" && typeof lon === "number") z.coords.push({ lat, lon });
}

// flood_severity n'a pas d'échelle documentée : 0..1 gardé tel quel, sinon ramené sur 5 ou 10.
function normalizeSeverity(v: unknown): number {
  if (typeof v !== "number" || !isFinite(v) || v <= 0) return 0;
  if (v <= 1) return v;
  return Math.min(1, v / (v <= 5 ? 5 : 10));
}

function avg(xs: number[]) {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function round(v: number) {
  return Math.round(v * 100) / 100;
}
