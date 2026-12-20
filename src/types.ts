export type SpotStatus = 'unexplored' | 'promising' | 'confirmed' | 'nothing' | 'restricted';
export type VisitStatus = 'confirmed' | 'promising' | 'nothing';

export interface Spot {
  id: string | number;
  created_by: string | null;
  created_at: string;
  name: string;
  lat: number;
  lon: number;
  elevation: number | null;
  status: SpotStatus;
  lidar_rating: number | null;
  sheet_code: string | null;
  description: string | null;
  is_verified: boolean;
  approved: boolean;
  visit_count: number;
  photo_count: number;
  comment_count: number;
  author_name: string | null;
  author_is_admin: boolean;
}

export interface Profile {
  id: string;
  display_name: string | null;
  is_admin: boolean;
}

export interface SpotComment {
  id: string | number;
  spot_id: string | number;
  body: string | null;
  is_visit: boolean;
  suggested_status: VisitStatus | null;
  photo_urls: string[] | string | null;
  created_at: string | null;
  profiles?: { display_name: string | null } | { display_name: string | null }[] | null;
}
