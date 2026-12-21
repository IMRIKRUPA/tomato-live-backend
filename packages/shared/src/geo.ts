const EARTH_RADIUS_KM = 6371;

export interface Coordinates {
  latitude: number;
  longitude: number;
}

export function isValidLatitude(lat: number): boolean {
  return Number.isFinite(lat) && lat >= -90 && lat <= 90;
}

export function isValidLongitude(lng: number): boolean {
  return Number.isFinite(lng) && lng >= -180 && lng <= 180;
}

/**
 * Computes the great-circle distance in kilometers between two GPS points
 * using the Haversine formula.
 */
export function haversineDistanceKm(from: Coordinates, to: Coordinates): number {
  const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;

  const deltaLat = toRadians(to.latitude - from.latitude);
  const deltaLng = toRadians(to.longitude - from.longitude);
  const fromLatRad = toRadians(from.latitude);
  const toLatRad = toRadians(to.latitude);

  const a =
    Math.sin(deltaLat / 2) * Math.sin(deltaLat / 2) +
    Math.cos(fromLatRad) *
      Math.cos(toLatRad) *
      Math.sin(deltaLng / 2) *
      Math.sin(deltaLng / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/**
 * Estimates travel time in whole minutes (minimum 1 when distance > 0).
 */
export function estimateEtaMinutes(distanceKm: number, averageSpeedKmh: number): number {
  if (!Number.isFinite(distanceKm) || distanceKm <= 0) {
    return 0;
  }
  if (!Number.isFinite(averageSpeedKmh) || averageSpeedKmh <= 0) {
    throw new Error('Average rider speed must be a positive number');
  }
  const minutes = (distanceKm / averageSpeedKmh) * 60;
  return Math.max(1, Math.ceil(minutes));
}
