import type { Tool } from '../types';
import { CATEGORIES, findNearby } from '../../services/geo';

export const nearbyTool: Tool = {
  name: 'find_nearby_places',
  description:
    "Find real places near the user's current location (restaurants, cafes, pharmacies, ATMs, petrol pumps, hospitals, parks, hotels, " +
    "etc.) with distances, from OpenStreetMap. Use for any 'near me', 'nearby', 'closest' or 'around here' request. It only works " +
    "when the user has shared their location. It gives names, distance, cuisine and hours but NOT ratings; use web_search afterwards " +
    'to look up ratings or reviews for the best candidates.',
  parameters: {
    type: 'object',
    properties: {
      category: {
        type: 'string',
        enum: Object.keys(CATEGORIES),
        description: "Kind of place. Use 'food' for general 'food places', 'restaurant' for sit-down meals.",
      },
      radius_m: { type: 'integer', description: 'Search radius in metres (default 1500, max 5000). Widen if few results.' },
    },
    required: ['category'],
  },
  label: (a) => `Finding ${String(a.category ?? 'places').replace(/_/g, ' ')} near you`,
  async run(args, ctx) {
    if (!ctx.location) {
      return {
        output: {
          error: 'no_location',
          note: "The user hasn't shared their location. Ask them to turn on the location button (pin icon) next to the message box, or to tell you their area or city.",
        },
      };
    }
    const category = typeof args.category === 'string' && args.category in CATEGORIES ? args.category : 'food';
    const radius = Math.min(5000, Math.max(300, Number(args.radius_m) || 1500));
    const { lat, lon } = ctx.location;
    try {
      const places = await findNearby(category, lat, lon, radius, ctx.signal);
      return {
        output: {
          area: ctx.location.place ?? 'your current location',
          category,
          radius_m: radius,
          count: places.length,
          places,
          ...(places.length === 0 ? { note: 'Nothing found in this radius. Try a larger radius or a different category.' } : {}),
        },
      };
    } catch (err) {
      return {
        output: {
          error: `Nearby search failed: ${(err as Error).message}`,
          note: ctx.location.place
            ? `Use web_search instead, with the area name, e.g. "best ${category} in ${ctx.location.place}".`
            : 'Use web_search instead, or ask the user for their area or city.',
        },
      };
    }
  },
};
