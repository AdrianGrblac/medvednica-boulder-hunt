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
  user_id: string | null;
  body: string | null;
  is_visit: boolean;
  suggested_status: VisitStatus | null;
  photo_urls: string[] | string | null;
  created_at: string | null;
  profiles?: { display_name: string | null } | { display_name: string | null }[] | null;
}

export interface ActivityLogEntry {
  id: string;
  created_at: string;
  actor_id: string | null;
  actor_name: string | null;
  table_name: 'spots' | 'comments';
  record_id: string;
  action: 'INSERT' | 'UPDATE' | 'DELETE';
  old_data: Record<string, unknown> | null;
  new_data: Record<string, unknown> | null;
  reverted_at: string | null;
  reverted_by: string | null;
}

export interface CommunityPost {
  id: string;
  created_at: string;
  author_id: string;
  author_name: string;
  parent_id: string | null;
  content: string;
}

export interface ExplorerLeaderboardEntry {
  user_id: string;
  display_name: string;
  unique_locations_count: number;
  total_reports_count: number;
  confirmed_found_count: number;
}
