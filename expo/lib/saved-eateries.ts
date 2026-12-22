import { BACKEND_URL } from '@/constants/backend';

/** An eatery from our own saved list (Overture Maps open data). */
export interface SavedEatery {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  area: string;
  address: string;
  category: string;
  country: string;
  /** The name itself shows the food searched for. */
  byName?: boolean;
}

export interface SavedReply {
  /** False where the saved list has no data yet (outside loaded countries). */
  covered: boolean;
  places: SavedEatery[];
  /** How far the search had to reach. */
  radiusKm: number;
}

/** Null when the list can't be reached, so the caller can search elsewhere. */
export async function fetchSavedEateries(body: {
  textQuery: string;
  latitude: number;
  longitude: number;
  brand: boolean;
  radiusKm?: number;
  limit?: number;
}): Promise<SavedReply | null> {
  try {
    const res = await fetch(`${BACKEND_URL}/eateries/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) return null;
    return (await res.json()) as SavedReply;
  } catch (e) {
    console.log('[Places Saved] Search failed:', e);
    return null;
  }
}
