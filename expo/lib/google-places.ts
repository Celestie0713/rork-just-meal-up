import { BACKEND_URL } from '@/constants/backend';

/** A real Google Maps listing, as our backend returns it. */
export interface MapsPlace {
  id: string;
  name: string;
  url: string;
  latitude: number;
  longitude: number;
  address: string;
  area: string;
}

export interface GoogleSearchReply {
  status: 'ok' | 'limit' | 'error';
  places?: MapsPlace[];
}

export async function fetchGooglePlaces(body: {
  textQuery: string;
  latitude: number;
  longitude: number;
  brand: boolean;
  deviceId: string;
}): Promise<GoogleSearchReply> {
  try {
    const res = await fetch(`${BACKEND_URL}/places-google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) return { status: 'error' };
    return (await res.json()) as GoogleSearchReply;
  } catch (e) {
    console.log('[Places Google] Search failed:', e);
    return { status: 'error' };
  }
}
