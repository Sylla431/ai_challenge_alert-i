/**
 * Adaptateurs entre les tables Supabase existantes (partagées avec une autre app,
 * structure prioritaire) et les types utilisés par l'app Expo.
 *
 *  - sos_signals : type_urgence -> type, localite -> quartier, auth_user_id -> user_id
 *  - sensors     : localite / dernierDonneeCapniveauEau / statut 'active' -> Sensor
 *  - conseil     : description -> contenu, titre déduit du type
 */
import type { Conseil, Sensor, SosSignal } from '@/store/types';

type Row = Record<string, any>;

// ── SOS ─────────────────────────────────────────────────────

export function fromSosRow(row: Row): SosSignal {
  return {
    id: String(row.id),
    user_id: row.auth_user_id ?? null,
    type: row.type_urgence ?? 'autre',
    priorite: row.priorite ?? 'moyenne',
    statut: row.statut ?? null,
    description: row.description ?? null,
    latitude: row.latitude ?? null,
    longitude: row.longitude ?? null,
    photo_url: row.photo_url ?? null,
    signe_precurseur: row.signe_precurseur ?? null,
    niveau_eau_estime: row.niveau_eau_estime ?? null,
    quartier: row.localite ?? null,
    created_at: row.created_at ?? row.signal_timestamp,
  };
}

export interface SosInput {
  userId: string;
  type: string;
  priorite: string;
  description: string;
  quartier: string | null;
  signePrecurseur: string | null;
  niveauEauEstime: number | null;
  latitude: number;
  longitude: number;
}

export function toSosInsert(input: SosInput) {
  return {
    auth_user_id: input.userId,
    type_urgence: input.type,
    priorite: input.priorite,
    description: input.description,
    localite: input.quartier || 'Non précisé', // NOT NULL dans la table existante
    signe_precurseur: input.signePrecurseur,
    niveau_eau_estime: input.niveauEauEstime,
    latitude: input.latitude,
    longitude: input.longitude,
  };
}

// ── Capteurs ────────────────────────────────────────────────

const SENSOR_STATUT_FROM_DB: Record<string, Sensor['statut']> = {
  active: 'actif',
  actif: 'actif',
  inactive: 'inactif',
  inactif: 'inactif',
  alerte: 'alerte',
};

export function fromSensorRow(row: Row): Sensor {
  return {
    id: String(row.id),
    nom: row.localite ?? String(row.id),
    quartier: row.localite ?? null,
    latitude: row.latitude ?? null,
    longitude: row.longitude ?? null,
    niveau_eau: row.dernierDonneeCapniveauEau ?? 0,
    statut: SENSOR_STATUT_FROM_DB[row.statut] ?? 'actif',
    derniere_lecture: row.timestamp ?? row.updated_at,
  };
}

export function toSensorLevelUpdate(level: number, alertThreshold = 2.0) {
  return {
    dernierDonneeCapniveauEau: level,
    statut: level > alertThreshold ? 'alerte' : 'active',
    timestamp: new Date().toISOString(),
  };
}

// ── Conseils ────────────────────────────────────────────────

// Types saisis dans la table conseil -> catégories de filtre de l'app
const CONSEIL_TYPE_FROM_DB: Record<string, Conseil['type']> = {
  'avant inondation': 'prevention',
  'pendant inondation': 'evacuation',
  'apres inondation': 'apres_inondation',
  'après inondation': 'apres_inondation',
  prevention: 'prevention',
  evacuation: 'evacuation',
  apres_inondation: 'apres_inondation',
  sante: 'sante',
  infrastructure: 'infrastructure',
};

export function fromConseilRow(row: Row): Conseil {
  const rawType = String(row.type ?? '').trim();
  return {
    id: String(row.id),
    titre: rawType || 'Conseil',
    contenu: row.description ?? '',
    type: CONSEIL_TYPE_FROM_DB[rawType.toLowerCase()] ?? 'prevention',
    quartier: null,
    ordre: Number(row.id) || 0,
  };
}
