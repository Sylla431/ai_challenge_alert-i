const WEBHOOK_URL = process.env.EXPO_PUBLIC_N8N_CITIZEN_WEBHOOK_URL?.trim();

export type CitizenFormType = 'sos' | 'savoir';

export type SosWebhookPayload = {
  form_type: 'sos';
  user_id: string;
  type: string;
  priorite: string;
  description: string;
  quartier: string | null;
  signe_precurseur: string | null;
  niveau_eau_estime: number | null;
  latitude: number;
  longitude: number;
  submitted_at: string;
};

export type SavoirWebhookPayload = {
  form_type: 'savoir';
  user_id: string;
  titre: string;
  description: string | null;
  quartier: string | null;
  type: string;
  submitted_at: string;
};

export type CitizenWebhookPayload = SosWebhookPayload | SavoirWebhookPayload;

/** Envoie la soumission au workflow n8n (non bloquant pour l'utilisateur). */
export async function notifyCitizenWebhook(payload: CitizenWebhookPayload): Promise<void> {
  if (!WEBHOOK_URL) return;

  try {
    const response = await fetch(WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      console.warn('[citizen-webhook] n8n responded with', response.status);
    }
  } catch (error) {
    console.warn('[citizen-webhook] failed to reach n8n:', error);
  }
}
