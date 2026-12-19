export type SpotStatus = 'unexplored' | 'promising' | 'confirmed' | 'nothing' | 'restricted';

export interface Spot {
  id: string | number;
  name: string;
  lat: number;
  lon: number;
  elevation: number | null;
  status: SpotStatus;
  lidar_rating: number | null;
  sheet_code: string | null;
  description: string | null;
}

export interface SpotComment {
  id: string | number;
  spot_id: string | number;
  content?: string | null;
  comment?: string | null;
  body?: string | null;
  photo_urls?: string[] | string | null;
  created_at?: string | null;
  profiles?: { display_name: string | null } | { display_name: string | null }[] | null;
}
