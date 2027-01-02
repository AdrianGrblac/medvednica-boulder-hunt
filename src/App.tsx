import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, CSSProperties, FormEvent, ReactNode } from 'react';
import proj4 from 'proj4';
import {
  Circle,
  CircleMarker,
  Marker,
  MapContainer,
  Pane,
  Polygon,
  Popup,
  TileLayer,
  Tooltip,
  useMap,
} from 'react-leaflet';
import L, { type LatLngTuple, type Map as LeafletMap, type LeafletMouseEvent } from 'leaflet';
import type { ActivityLogEntry, CommunityPost, ExplorerLeaderboardEntry, Profile, Spot, SpotComment, SpotStatus, VisitStatus } from './types';
import { supabase } from './lib/supabase';
import { ReportEditor } from './ReportEditor';
import { getErrorMessage, getPhotoUrls, uploadReportPhotos } from './lib/reportPhotos';

type Tab = 'map' | 'guide' | 'activity';
type BaseMap = 'topo' | 'street' | 'satellite';
type AuthModalMode = 'login' | 'register' | 'forgot' | 'recovery' | 'recovery-done';
type UserLocation = { lat: number; lon: number; accuracy: number };
type ReportPhoto = { file: File; preview: string };
type DguSheet = { name: string; minX: number; minY: number; maxX: number; maxY: number };
type ProjectedBounds = { minX: number; minY: number; maxX: number; maxY: number };
type ImportPoint = {
  name: string;
  lidar_rating: number | null;
  lat: number;
  lon: number;
  elevation: number | null;
  description: string | null;
  included: boolean;
  nearbySpotName: string | null;
};
function parseNameAndLidarRating(rawName: string, fallbackName: string) {
  const match = rawName.trim().match(/^([1-5])\s*;\s*(.*)$/);
  if (match) {
    return {
      lidar_rating: Number(match[1]),
      name: match[2].trim() || fallbackName,
    };
  }
  return {
    lidar_rating: null,
    name: rawName.trim() || fallbackName,
  };
}
type AdminRequest = {
  id: string | number;
  user_id: string;
  message: string;
  status: 'pending' | 'approved' | 'rejected';
  created_at: string;
  profiles?: { display_name: string | null } | { display_name: string | null }[] | null;
};

const STATUS_META: Record<SpotStatus, { label: string; color: string }> = {
  unexplored: { label: 'Neistraženo', color: '#e65f4f' },
  promising: { label: 'Obećavajuće', color: '#e89a43' },
  confirmed: { label: 'Potvrđeno', color: '#4d9d70' },
  nothing: { label: 'Nema ništa', color: '#929994' },
  restricted: { label: 'Privatno / zabranjeno', color: '#303632' },
};

const VISIT_STATUS_LABEL: Record<VisitStatus, string> = {
  confirmed: 'Potvrđen boulder',
  promising: 'Obećavajuće',
  nothing: 'Nema ništa / loša stijena',
};

const TILE_LAYERS: Record<BaseMap, { name: string; url: string; attribution: string }> = {
  topo: {
    name: 'Topo',
    url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, <a href="https://opentopomap.org">OpenTopoMap</a>',
  },
  street: {
    name: 'Karta',
    url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  },
  satellite: {
    name: 'Satelit',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Tiles &copy; Esri',
  },
};

const EPSG_3765 = '+proj=tmerc +lat_0=0 +lon_0=16.5 +k=0.9999 +x_0=500000 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs';
const USER_LOCATION_ICON = L.divIcon({
  className: 'user-location-icon',
  html: '<span></span>',
  iconSize: [24, 24],
  iconAnchor: [12, 12],
});

let dof2DataCache: DguSheet[] | null = null;
let dof2FetchPromise: Promise<DguSheet[]> | null = null;

function parseDof2Csv(text: string): DguSheet[] {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) throw new Error('CSV datoteka DGU listova je prazna.');
  const headers = lines[0].split(',');
  const indexes = ['name', 'minX', 'minY', 'maxX', 'maxY'].map((column) => headers.indexOf(column));
  if (indexes.some((index) => index < 0)) throw new Error('CSV nema očekivana polja za DGU listove.');
  const rows: DguSheet[] = [];

  for (let lineIndex = 1; lineIndex < lines.length; lineIndex += 1) {
    const values: string[] = [];
    let value = '';
    let quoted = false;
    const line = lines[lineIndex];
    for (let index = 0; index < line.length; index += 1) {
      const character = line[index];
      if (character === '"') {
        if (quoted && line[index + 1] === '"') {
          value += '"';
          index += 1;
        } else {
          quoted = !quoted;
        }
      } else if (character === ',' && !quoted) {
        values.push(value);
        value = '';
      } else {
        value += character;
      }
    }
    values.push(value);
    const [name, minX, minY, maxX, maxY] = indexes.map((index) => values[index] ?? '');
    const bounds = [minX, minY, maxX, maxY].map(Number);
    if (!name || !bounds.every(Number.isFinite)) {
      throw new Error(`Neispravan redak ${lineIndex + 1} u CSV datoteci DGU listova.`);
    }
    rows.push({ name, minX: bounds[0], minY: bounds[1], maxX: bounds[2], maxY: bounds[3] });
  }
  return rows;
}

function loadDof2Data() {
  if (dof2DataCache) return Promise.resolve(dof2DataCache);
  if (!dof2FetchPromise) {
    dof2FetchPromise = fetch('/dof2_hr.csv')
      .then(async (response) => {
        if (!response.ok) throw new Error(`DGU listove nije moguće učitati (HTTP ${response.status}).`);
        return parseDof2Csv(await response.text());
      })
      .then((rows) => {
        dof2DataCache = rows;
        return rows;
      })
      .catch((error: unknown) => {
        dof2FetchPromise = null;
        throw error;
      });
  }
  return dof2FetchPromise;
}

function projectedViewport(map: LeafletMap): ProjectedBounds {
  const bounds = map.getBounds();
  const corners = [
    bounds.getNorthWest(),
    bounds.getNorthEast(),
    bounds.getSouthWest(),
    bounds.getSouthEast(),
  ].map(({ lat, lng }) => proj4('EPSG:4326', EPSG_3765, [lng, lat]));
  const buffer = 1500;
  return {
    minX: Math.min(...corners.map(([x]) => x)) - buffer,
    minY: Math.min(...corners.map(([, y]) => y)) - buffer,
    maxX: Math.max(...corners.map(([x]) => x)) + buffer,
    maxY: Math.max(...corners.map(([, y]) => y)) + buffer,
  };
}

function DguSheetLayer({
  enabled,
  selectedNames,
  onToggleSelection,
  onNotice,
  onCopyStatus,
}: {
  enabled: boolean;
  selectedNames: string[];
  onToggleSelection: (name: string) => void;
  onNotice: (message: string) => void;
  onCopyStatus: (message: string) => void;
}) {
  const map = useMap();
  const [sheets, setSheets] = useState<DguSheet[]>([]);
  const [zoom, setZoom] = useState(map.getZoom());
  const [viewport, setViewport] = useState(() => projectedViewport(map));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [hoveredSheetName, setHoveredSheetName] = useState('');
  const [popupSheet, setPopupSheet] = useState<{ sheet: DguSheet; position: LatLngTuple } | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setError('');
    setLoading(true);
    void loadDof2Data()
      .then((rows) => {
        if (active) setSheets(rows);
      })
      .catch((loadError: unknown) => {
        if (active) setError(loadError instanceof Error ? loadError.message : 'DGU listove nije moguće učitati.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [enabled]);

  useEffect(() => {
    const updateViewport = () => {
      setZoom(map.getZoom());
      setViewport(projectedViewport(map));
    };
    map.on('moveend zoomend', updateViewport);
    updateViewport();
    return () => { map.off('moveend zoomend', updateViewport); };
  }, [map]);

  const { visibleSheets, matchingCount } = useMemo(() => {
    if (!enabled || loading || error || zoom < 11 || sheets.length === 0) {
      return { visibleSheets: [] as DguSheet[], matchingCount: 0 };
    }
    const candidates = sheets.filter((sheet) => (
      sheet.minX <= viewport.maxX
      && sheet.maxX >= viewport.minX
      && sheet.minY <= viewport.maxY
      && sheet.maxY >= viewport.minY
    ));
    if (candidates.length <= 400) return { visibleSheets: candidates, matchingCount: candidates.length };
    const centerX = (viewport.minX + viewport.maxX) / 2;
    const centerY = (viewport.minY + viewport.maxY) / 2;
    return {
      visibleSheets: candidates
        .sort((a, b) => {
          const distanceA = (a.minX + a.maxX - 2 * centerX) ** 2 + (a.minY + a.maxY - 2 * centerY) ** 2;
          const distanceB = (b.minX + b.maxX - 2 * centerX) ** 2 + (b.minY + b.maxY - 2 * centerY) ** 2;
          return distanceA - distanceB;
        })
        .slice(0, 400),
      matchingCount: candidates.length,
    };
  }, [enabled, error, loading, sheets, viewport, zoom]);

  const projectedVisibleSheets = useMemo(() => visibleSheets.map((sheet) => ({
    sheet,
    corners: [
      [sheet.minX, sheet.minY],
      [sheet.maxX, sheet.minY],
      [sheet.maxX, sheet.maxY],
      [sheet.minX, sheet.maxY],
    ].map(([x, y]) => {
      const [lon, lat] = proj4(EPSG_3765, 'EPSG:4326', [x, y]);
      return [lat, lon] as LatLngTuple;
    }),
  })), [visibleSheets]);

  useEffect(() => {
    if (!enabled) {
      onNotice('');
    } else if (loading) {
      onNotice('Učitavanje DGU listova…');
    } else if (error) {
      onNotice(error);
    } else if (zoom < 11) {
      onNotice('Približi kartu za prikaz DGU listova (1:2000)');
    } else if (matchingCount > 400) {
      onNotice('Prikazano je 400 najbližih DGU listova. Približi kartu za detaljniji prikaz.');
    } else {
      onNotice('');
    }
  }, [enabled, error, loading, matchingCount, onNotice, zoom]);

  useEffect(() => {
    if (!enabled || zoom < 11 || visibleSheets.length === 0) {
      setHoveredSheetName('');
      setPopupSheet(null);
      return;
    }

    let activeName = '';
    const tooltip = L.tooltip({ sticky: true, direction: 'top' });
    const findSheet = (event: LeafletMouseEvent) => {
      const [x, y] = proj4('EPSG:4326', EPSG_3765, [event.latlng.lng, event.latlng.lat]);
      return visibleSheets.find((sheet) => x >= sheet.minX && x <= sheet.maxX && y >= sheet.minY && y <= sheet.maxY);
    };
    const handleMouseMove = (event: LeafletMouseEvent) => {
      const sheet = findSheet(event);
      const nextName = sheet?.name ?? '';
      if (nextName !== activeName) {
        activeName = nextName;
        setHoveredSheetName(nextName);
      }
      if (sheet) {
        tooltip.setContent(sheet.name).setLatLng(event.latlng);
        map.openTooltip(tooltip);
      } else {
        map.closeTooltip(tooltip);
      }
    };
    const handleClick = (event: LeafletMouseEvent) => {
      if (event.propagatedFrom?.options?.pane === 'overlayPane') return;
      const sheet = findSheet(event);
      if (sheet) setPopupSheet({ sheet, position: [event.latlng.lat, event.latlng.lng] });
    };

    map.on('mousemove', handleMouseMove);
    map.on('click', handleClick);
    return () => {
      map.off('mousemove', handleMouseMove);
      map.off('click', handleClick);
      map.closeTooltip(tooltip);
    };
  }, [enabled, map, visibleSheets, zoom]);

  return enabled && zoom >= 11 && !loading && !error ? (
    <>
      <Pane name="dof2-list-pane" style={{ zIndex: 350 }}>
        {projectedVisibleSheets.map(({ sheet, corners }) => {
          const selected = selectedNames.includes(sheet.name);
          const hovered = hoveredSheetName === sheet.name;
          const pathOptions = {
            color: selected ? '#d07a35' : hovered ? '#243f2b' : '#385842',
            weight: selected || hovered ? 2 : 1,
            fillColor: selected ? '#e5a84f' : '#8ea98b',
            fillOpacity: selected ? 0.3 : hovered ? 0.17 : 0.09,
          };
          return (
            <Polygon
              key={sheet.name}
              positions={corners}
              pane="dof2-list-pane"
              pathOptions={pathOptions}
            />
          );
        })}
      </Pane>
      {popupSheet && (
        <Popup pane="popupPane" position={popupSheet.position} autoPan={false} eventHandlers={{ remove: () => setPopupSheet(null) }}>
          <div className="dgu-popup">
            <strong>{popupSheet.sheet.name}</strong>
            <button type="button" onClick={(event) => {
              event.stopPropagation();
              void (async () => {
                try {
                  await navigator.clipboard.writeText(popupSheet.sheet.name);
                  onCopyStatus(`Oznaka ${popupSheet.sheet.name} kopirana.`);
                } catch {
                  onCopyStatus('Oznaku nije moguće kopirati iz ovog preglednika.');
                }
              })();
            }}>Kopiraj oznaku</button>
            <button type="button" onClick={(event) => {
              event.stopPropagation();
              onToggleSelection(popupSheet.sheet.name);
            }}>{selectedNames.includes(popupSheet.sheet.name) ? 'Ukloni s popisa' : 'Dodaj na popis za DGU'}</button>
          </div>
        </Popup>
      )}
    </>
  ) : null;
}

function MapResizer({ panelOpen }: { panelOpen: boolean }) {
  const map = useMap();
  useEffect(() => {
    const timer = window.setTimeout(() => map.invalidateSize(), 280);
    return () => window.clearTimeout(timer);
  }, [map, panelOpen]);
  return null;
}

function MapFocusController({ spot, onFocused }: { spot: Spot | null; onFocused: () => void }) {
  const map = useMap();
  useEffect(() => {
    if (!spot) return;
    map.setView([spot.lat, spot.lon], Math.max(map.getZoom(), 16));
    onFocused();
  }, [map, spot, onFocused]);
  return null;
}

function UserLocationTracker({
  active,
  centerRequest,
  onPosition,
  onError,
  onStop,
}: {
  active: boolean;
  centerRequest: number;
  onPosition: (location: UserLocation) => void;
  onError: (message: string) => void;
  onStop: () => void;
}) {
  const map = useMap();
  const latestPosition = useRef<UserLocation | null>(null);
  const displayedPosition = useRef<UserLocation | null>(null);
  const [reportedPosition, setReportedPosition] = useState<UserLocation | null>(null);
  const [mapPosition, setMapPosition] = useState<UserLocation | null>(null);

  useEffect(() => {
    if (!active) return;

    const hostname = window.location.hostname;
    const isLocalhost = hostname === 'localhost' || hostname.endsWith('.localhost')
      || hostname === '127.0.0.1' || hostname === '[::1]';
    if (!window.isSecureContext && !isLocalhost) {
      onError('Prikaz lokacije zahtijeva sigurnu HTTPS vezu.');
      onStop();
      return;
    }
    if (!navigator.geolocation) {
      onError('Ovaj preglednik ne podržava geolokaciju.');
      onStop();
      return;
    }

    let watchId: number | null = null;
    let watchGeneration = 0;
    let fallbackStarted = false;
    let centeredOnFirstFix = false;
    let cancelled = false;

    const clearCurrentWatch = () => {
      if (watchId !== null) {
        navigator.geolocation.clearWatch(watchId);
        watchId = null;
      }
    };

    const handleError = (error: GeolocationPositionError) => {
      if (cancelled) return;
      if (error.code === error.TIMEOUT && !fallbackStarted) {
        fallbackStarted = true;
        clearCurrentWatch();
        startWatch(false);
        return;
      }

      clearCurrentWatch();
      onError(error.code === error.PERMISSION_DENIED
        ? 'Pristup lokaciji je odbijen. Omogući lokaciju u postavkama preglednika.'
        : error.code === error.POSITION_UNAVAILABLE
          ? 'Trenutno nije moguće odrediti GPS lokaciju.'
          : error.code === error.TIMEOUT
            ? 'Isteklo je vrijeme čekanja na GPS signal. Pokušaj ponovno.'
            : 'Lokaciju nije moguće odrediti. Pokušaj ponovno.');
      onStop();
    };

    function startWatch(enableHighAccuracy: boolean) {
      const generation = ++watchGeneration;
      watchId = navigator.geolocation.watchPosition(
        (position) => {
          if (cancelled || generation !== watchGeneration) return;
          const location = {
            lat: position.coords.latitude,
            lon: position.coords.longitude,
            accuracy: position.coords.accuracy,
          };
          latestPosition.current = location;
          setReportedPosition(location);
          onPosition(location);
          if (!centeredOnFirstFix) {
            map.flyTo([location.lat, location.lon], 16);
            centeredOnFirstFix = true;
          }
        },
        (error) => {
          if (cancelled || generation !== watchGeneration) return;
          handleError(error);
        },
        { enableHighAccuracy, timeout: 15000, maximumAge: 10000 },
      );
    }

    startWatch(true);
    return () => {
      cancelled = true;
      clearCurrentWatch();
    };
  }, [active, map, onError, onPosition, onStop]);

  useEffect(() => {
    if (!reportedPosition) return;
    const start = displayedPosition.current ?? reportedPosition;
    const startedAt = performance.now();
    let frame = 0;
    const animate = (now: number) => {
      const progress = Math.min((now - startedAt) / 350, 1);
      const eased = progress * (2 - progress);
      const next = {
        lat: start.lat + (reportedPosition.lat - start.lat) * eased,
        lon: start.lon + (reportedPosition.lon - start.lon) * eased,
        accuracy: start.accuracy + (reportedPosition.accuracy - start.accuracy) * eased,
      };
      displayedPosition.current = next;
      setMapPosition(next);
      if (progress < 1) frame = requestAnimationFrame(animate);
    };
    frame = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(frame);
  }, [reportedPosition]);

  useEffect(() => {
    if (centerRequest === 0 || !latestPosition.current) return;
    const { lat, lon } = latestPosition.current;
    map.flyTo([lat, lon], 16);
  }, [centerRequest, map]);

  const location = mapPosition;
  return location ? (
    <Pane name="user-location" style={{ zIndex: 650 }}>
      <Circle
        center={[location.lat, location.lon]}
        radius={location.accuracy}
        interactive={false}
        pathOptions={{ color: '#2878e8', weight: 1.5, fillColor: '#438df0', fillOpacity: 0.18 }}
      />
      <Marker
        position={[location.lat, location.lon]}
        icon={USER_LOCATION_ICON}
        interactive={false}
        keyboard={false}
        zIndexOffset={1000}
      />
    </Pane>
  ) : null;
}

function formatCoordinates(value: number) {
  return value.toFixed(5);
}

function distanceMeters(lat1: number, lon1: number, lat2: number, lon2: number) {
  const radians = (degrees: number) => degrees * Math.PI / 180;
  const dLat = radians(lat2 - lat1);
  const dLon = radians(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function nearbySpotName(lat: number, lon: number, spots: Spot[]) {
  const nearby = spots
    .map((spot) => ({ spot, distance: distanceMeters(lat, lon, spot.lat, spot.lon) }))
    .filter(({ distance }) => distance <= 15)
    .sort((a, b) => a.distance - b.distance)[0];
  return nearby?.spot.name ?? null;
}

function parseCoordinate(value: string, min: number, max: number) {
  const coordinate = Number(value.trim());
  return Number.isFinite(coordinate) && coordinate >= min && coordinate <= max ? coordinate : null;
}

function profileName(profile: SpotComment['profiles']) {
  if (Array.isArray(profile)) return profile[0]?.display_name;
  return profile?.display_name;
}

function displayableName(name: string | null | undefined) {
  const trimmed = name?.trim();
  return trimmed && !/[^\s@]+@[^\s@]+\.[^\s@]+/.test(trimmed) ? trimmed : null;
}

function addedByLabel(spot: Spot) {
  return `Dodao/la: ${displayableName(spot.author_name) ?? 'Nepoznato'}`;
}

function reviewerLabel(spot: Spot, reviewers: string[] | undefined) {
  if (spot.status === 'unexplored') return null;
  const uniqueReviewers = [...new Set((reviewers ?? []).map(displayableName).filter((name): name is string => name !== null))];
  if (uniqueReviewers.length === 0) {
    const fallbackName = displayableName(spot.author_name);
    return fallbackName ? `Pregledao/la: ${fallbackName}` : null;
  }
  if (uniqueReviewers.length === 1) return `Pregledao/la: ${uniqueReviewers[0]}`;
  const names = uniqueReviewers.length > 3
    ? `${uniqueReviewers.slice(0, 2).join(', ')} i još ${uniqueReviewers.length - 2}`
    : uniqueReviewers.join(', ');
  return `Pregledali: ${names}`;
}

async function loadVisitReviewers(): Promise<Record<string, string[]>> {
  if (!supabase) return {};
  const reviewersBySpot = new Map<string, Set<string>>();
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await supabase
      .from('comments')
      .select('spot_id, profiles(display_name)')
      .eq('is_visit', true)
      .order('created_at', { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) throw new Error(`Terenske izvještaje nije moguće učitati: ${error.message}`);
    const reports = data ?? [];
    for (const report of reports) {
      const name = displayableName(profileName(report.profiles));
      if (!name) continue;
      const spotId = String(report.spot_id);
      const authors = reviewersBySpot.get(spotId) ?? new Set<string>();
      authors.add(name);
      reviewersBySpot.set(spotId, authors);
    }
    if (reports.length < pageSize) break;
  }
  return Object.fromEntries([...reviewersBySpot].map(([spotId, names]) => [spotId, [...names]]));
}

function escapeXml(value: string) {
  return value.replace(/[<>&'"]/g, (character) => ({
    '<': '&lt;',
    '>': '&gt;',
    '&': '&amp;',
    "'": '&apos;',
    '"': '&quot;',
  })[character] ?? character);
}

function downloadGpx(spot: Spot) {
  const elevation = spot.elevation === null ? '' : `\n      <ele>${spot.elevation}</ele>`;
  const description = spot.description
    ? `\n      <desc>${escapeXml(spot.description)}</desc>`
    : '';
  const gpxDocument = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Medvednica Boulder Hunt" xmlns="http://www.topografix.com/GPX/1/1">
  <wpt lat="${spot.lat}" lon="${spot.lon}">${elevation}
    <name>${escapeXml(spot.name)}</name>${description}
  </wpt>
</gpx>`;
  const url = URL.createObjectURL(new Blob([gpxDocument], { type: 'application/gpx+xml;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${spot.name.trim().replace(/[^a-z0-9-_]+/gi, '-').replace(/^-|-$/g, '') || 'boulder-lokacija'}.gpx`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function verificationLabel(spot: Spot) {
  if (spot.is_verified) return 'Verificirano';
  if (spot.status !== 'unexplored') return 'Neverificirano';
  return null;
}

function SpotDetails({
  spot,
  profile,
  reviewersBySpot,
  onClose,
  onRefresh,
  onSpotUpdated,
  onImageOpen,
}: {
  spot: Spot;
  profile: Profile | null;
  reviewersBySpot: Record<string, string[]>;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onSpotUpdated: (spot: Spot) => void;
  onImageOpen: (url: string) => void;
}) {
  const [comments, setComments] = useState<SpotComment[]>([]);
  const [commentsLoading, setCommentsLoading] = useState(true);
  const [commentsError, setCommentsError] = useState('');
  const [commentText, setCommentText] = useState('');
  const [isVisit, setIsVisit] = useState(false);
  const [suggestedStatus, setSuggestedStatus] = useState<VisitStatus>('confirmed');
  const [photos, setPhotos] = useState<ReportPhoto[]>([]);
  const photosRef = useRef(photos);
  photosRef.current = photos;
  const [submitting, setSubmitting] = useState(false);
  const [reportError, setReportError] = useState('');
  const [editingReportId, setEditingReportId] = useState<SpotComment['id'] | null>(null);
  const [adminError, setAdminError] = useState('');
  const [adminBusy, setAdminBusy] = useState(false);
  const [editStatus, setEditStatus] = useState<SpotStatus>(spot.status);
  const [editVerified, setEditVerified] = useState(spot.is_verified);
  const [editName, setEditName] = useState(spot.name);
  const [editLatitude, setEditLatitude] = useState(String(spot.lat));
  const [editLongitude, setEditLongitude] = useState(String(spot.lon));
  const [editElevation, setEditElevation] = useState(spot.elevation?.toString() ?? '');
  const [editSheetCode, setEditSheetCode] = useState(spot.sheet_code ?? '');
  const [editDescription, setEditDescription] = useState(spot.description ?? '');
  const [editLidarRating, setEditLidarRating] = useState(spot.lidar_rating?.toString() ?? '');
  const [authorEditing, setAuthorEditing] = useState(false);
  const [authorEditBusy, setAuthorEditBusy] = useState(false);
  const [authorEditError, setAuthorEditError] = useState('');

  const loadComments = useCallback(async () => {
    if (!supabase) {
      setCommentsError('Povezivanje sa Supabaseom nije konfigurirano.');
      setCommentsLoading(false);
      return;
    }
    setCommentsLoading(true);
    const { data, error } = await supabase
      .from('comments')
      .select('*, profiles(display_name)')
      .eq('spot_id', spot.id)
      .order('created_at', { ascending: false });
    if (error) {
      setCommentsError(`Komentari se ne mogu učitati: ${error.message}`);
    } else {
      setCommentsError('');
      setComments((data ?? []) as SpotComment[]);
    }
    setCommentsLoading(false);
  }, [spot.id]);

  useEffect(() => {
    void loadComments();
  }, [loadComments]);

  useEffect(() => {
    setAuthorEditing(false);
    setEditStatus(spot.status);
    setEditVerified(spot.is_verified);
    setEditName(spot.name);
    setEditLatitude(String(spot.lat));
    setEditLongitude(String(spot.lon));
    setEditElevation(spot.elevation?.toString() ?? '');
    setEditSheetCode(spot.sheet_code ?? '');
    setEditDescription(spot.description ?? '');
    setEditLidarRating(spot.lidar_rating?.toString() ?? '');
    setAuthorEditError('');
  }, [spot]);

  useEffect(() => () => {
    photosRef.current.forEach(({ preview }) => URL.revokeObjectURL(preview));
  }, []);

  const status = STATUS_META[spot.status] ?? STATUS_META.unexplored;
  const verification = verificationLabel(spot);
  const reviewer = reviewerLabel(spot, reviewersBySpot[String(spot.id)]);
  const mapyUrl = `https://mapy.com/turisticka?source=coor&id=${spot.lon}%2C${spot.lat}&x=${spot.lon}&y=${spot.lat}&z=16`;

  async function handlePhotoChange(event: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.target.files ?? []);
    event.target.value = '';
    const available = 3 - photos.length;
    if (selected.length > available) {
      setReportError('Možete priložiti najviše 3 slike po izvještaju.');
    } else {
      setReportError('');
    }
    const next = selected.slice(0, available).filter((file) => file.type.startsWith('image/'));
    setPhotos((current) => [
      ...current,
      ...next.map((file) => ({ file, preview: URL.createObjectURL(file) })),
    ]);
  }

  function removePhoto(index: number) {
    setPhotos((current) => {
      const selected = current[index];
      if (selected) URL.revokeObjectURL(selected.preview);
      return current.filter((_, photoIndex) => photoIndex !== index);
    });
  }

  async function submitReport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase || !profile) return;
    if (isVisit && !suggestedStatus) {
      setReportError('Odaberite što ste pronašli na lokaciji.');
      return;
    }
    if (!commentText.trim() && photos.length === 0 && !isVisit) {
      setReportError('Dodajte komentar, fotografiju ili označite terenski posjet.');
      return;
    }
    setSubmitting(true);
    setReportError('');
    try {
      const uploadedUrls = await uploadReportPhotos(photos.map(({ file }) => file), profile.id);

      const { error } = await supabase.from('comments').insert({
        spot_id: spot.id,
        user_id: profile.id,
        body: commentText.trim() || null,
        photo_urls: uploadedUrls,
        is_visit: isVisit,
        suggested_status: isVisit ? suggestedStatus : null,
      });
      if (error) throw new Error(`Izvještaj se ne može spremiti: ${error.message}`);
      setCommentText('');
      setIsVisit(false);
      setSuggestedStatus('confirmed');
      photos.forEach(({ preview }) => URL.revokeObjectURL(preview));
      setPhotos([]);
      await Promise.all([loadComments(), onRefresh()]);
    } catch (error) {
      console.error('Greška pri slanju izvještaja:', error);
      setReportError(`Izvještaj nije moguće poslati: ${getErrorMessage(error)}`);
    } finally {
      setSubmitting(false);
    }
  }

  async function updateSpot(values: Partial<Spot>) {
    if (!supabase) return;
    setAdminBusy(true);
    setAdminError('');
    const { error } = await supabase.from('spots').update(values).eq('id', spot.id);
    if (error) {
      setAdminError(`Promjena točke nije uspjela: ${error.message}`);
    } else {
      const next = { ...spot, ...values };
      onSpotUpdated(next);
      await onRefresh();
    }
    setAdminBusy(false);
  }

  async function saveAuthorEdits() {
    if (!supabase || !profile || spot.created_by !== profile.id) return;
    const lat = Number(editLatitude);
    const lon = Number(editLongitude);
    const elevation = editElevation.trim() === '' ? null : Number(editElevation);
    const rating = editLidarRating === '' ? null : Number(editLidarRating);
    if (!editName.trim()) {
      setAuthorEditError('Naziv točke je obavezan.');
      return;
    }
    if (!editLatitude.trim() || !editLongitude.trim() || !Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
      setAuthorEditError('Unesi valjane GPS koordinate.');
      return;
    }
    if (elevation !== null && !Number.isFinite(elevation)) {
      setAuthorEditError('Visina mora biti broj ili prazna.');
      return;
    }
    if (rating !== null && (!Number.isInteger(rating) || rating < 1 || rating > 5)) {
      setAuthorEditError('Odaberi ocjenu od 1 do 5 ili ukloni ocjenu.');
      return;
    }
    setAuthorEditBusy(true);
    setAuthorEditError('');
    const updatedValues = {
      name: editName.trim(),
      lat,
      lon,
      elevation,
      status: editStatus,
      lidar_rating: rating,
      sheet_code: editSheetCode.trim() || null,
      description: editDescription.trim() || null,
    };
    const { error } = await supabase.rpc('update_own_spot_details', {
      p_spot_id: String(spot.id),
      p_changes: updatedValues,
    });
    if (error) {
      setAuthorEditError(`Izmjene se ne mogu spremiti: ${error.message}`);
      setAuthorEditBusy(false);
      return;
    }
    onSpotUpdated({ ...spot, ...updatedValues });
    setAuthorEditing(false);
    await onRefresh();
    setAuthorEditBusy(false);
  }

  function openAuthorEditor() {
    setEditStatus(spot.status);
    setEditName(spot.name);
    setEditLatitude(String(spot.lat));
    setEditLongitude(String(spot.lon));
    setEditElevation(spot.elevation?.toString() ?? '');
    setEditSheetCode(spot.sheet_code ?? '');
    setEditDescription(spot.description ?? '');
    setEditLidarRating(spot.lidar_rating?.toString() ?? '');
    setAuthorEditError('');
    setAuthorEditing(true);
  }

  function cancelAuthorEditing() {
    setAuthorEditing(false);
    setAuthorEditError('');
  }

  async function deleteSpot() {
    if (!supabase || !window.confirm(`Želite li obrisati točku „${spot.name}”?`)) return;
    setAdminBusy(true);
    const { error } = await supabase.from('spots').delete().eq('id', spot.id);
    if (error) {
      setAdminError(`Točka se ne može obrisati: ${error.message}`);
      setAdminBusy(false);
    } else {
      onClose();
      await onRefresh();
    }
  }

  return (
    <aside className="spot-panel" aria-label={`Detalji lokacije ${spot.name}`}>
      <div className="panel-grabber" />
      <div className="panel-scroll">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">TERENSKA LOKACIJA</p>
            <div className="spot-title-row">
              <h2>{spot.name || 'Neimenovana lokacija'}</h2>
              {profile?.id === spot.created_by && !authorEditing && (
                <button
                  type="button"
                  className="spot-edit-toggle"
                  aria-label="Uredi podatke točke"
                  title="Uredi podatke točke"
                  onClick={openAuthorEditor}
                >
                  ✎
                </button>
              )}
            </div>
          </div>
          <button className="icon-button close-button" onClick={onClose} aria-label="Zatvori detalje">×</button>
        </div>

        <div className="spot-primary-info">
          <div className="stat-card spot-primary-rating">
            <span className="stat-icon">✳</span>
            <span className="stat-label">LiDAR ocjena</span>
            <strong>{spot.lidar_rating ? `${spot.lidar_rating} / 5` : 'Nije ocijenjeno'}</strong>
          </div>
          {spot.description && (
            <section className="description-section">
              <h3>Komentar</h3>
              <p>{spot.description}</p>
            </section>
          )}
        </div>
        {profile?.id === spot.created_by && authorEditing && (
          <section className="author-spot-editor">
            <h3>Uredi podatke točke</h3>
            <label className="form-field">
              <span>Naziv *</span>
              <input required maxLength={100} value={editName} onChange={(event) => setEditName(event.target.value)} />
            </label>
            <label className="form-field">
              <span>LiDAR ocjena</span>
              <select value={editLidarRating} onChange={(event) => setEditLidarRating(event.target.value)}>
                <option value="">Bez ocjene</option>
                {[1, 2, 3, 4, 5].map((rating) => <option value={rating} key={rating}>{rating} / 5</option>)}
              </select>
            </label>
            <label className="form-field">
              <span>Komentar / opis</span>
              <textarea rows={3} maxLength={500} value={editDescription} onChange={(event) => setEditDescription(event.target.value)} />
            </label>
            <div className="coordinate-fields">
              <label className="form-field">
                <span>Geografska širina (lat) *</span>
                <input type="number" step="any" required value={editLatitude} onChange={(event) => setEditLatitude(event.target.value)} />
              </label>
              <label className="form-field">
                <span>Geografska dužina (lon) *</span>
                <input type="number" step="any" required value={editLongitude} onChange={(event) => setEditLongitude(event.target.value)} />
              </label>
            </div>
            <label className="form-field">
              <span>Nadmorska visina (m)</span>
              <input type="number" step="any" value={editElevation} onChange={(event) => setEditElevation(event.target.value)} placeholder="Nije navedena" />
            </label>
            <label className="form-field">
              <span>Status</span>
              <select value={editStatus} onChange={(event) => setEditStatus(event.target.value as SpotStatus)}>
                {Object.entries(STATUS_META).map(([value, meta]) => <option value={value} key={value}>{meta.label}</option>)}
              </select>
            </label>
            <label className="form-field">
              <span>DGU list</span>
              <input maxLength={60} value={editSheetCode} onChange={(event) => setEditSheetCode(event.target.value)} />
            </label>
            {authorEditError && <p className="inline-error">{authorEditError}</p>}
            <div className="author-edit-actions">
              <button type="button" className="button button-secondary" disabled={authorEditBusy} onClick={cancelAuthorEditing}>Odustani</button>
              <button type="button" className="button button-primary" disabled={authorEditBusy} onClick={() => void saveAuthorEdits()}>
                {authorEditBusy ? 'Spremanje…' : 'Spremi promjene'}
              </button>
            </div>
            <p className="author-edit-note">Odobrenje i verifikaciju mogu mijenjati samo Lovci.</p>
          </section>
        )}
        <div className="spot-badges">
          <span className="status-badge" style={{ '--status-color': status.color } as CSSProperties}>
            <span className="status-dot" />
            {status.label}
          </span>
          {verification && <span className={`verification-badge ${spot.is_verified ? 'verified' : 'unverified'}`}>{verification}</span>}
        </div>
        <p className="spot-author">{addedByLabel(spot)}</p>
        {reviewer && <p className="spot-reviewer">{reviewer}</p>}
        <p className="spot-counter">{spot.visit_count} posjeta · {spot.photo_count} slika · {spot.comment_count} komentara</p>
        <div className="spot-stats single-stat">
          <div className="stat-card">
            <span className="stat-icon">↗</span>
            <span className="stat-label">Nadmorska visina</span>
            <strong>{spot.elevation !== null ? `${spot.elevation} m` : '—'}</strong>
          </div>
        </div>
        {spot.sheet_code && <div className="detail-row"><span>DGU list</span><strong>{spot.sheet_code}</strong></div>}
        <div className="coordinates">
          <span>KOORDINATE</span>
          <strong>{formatCoordinates(spot.lat)}° N, {formatCoordinates(spot.lon)}° E</strong>
        </div>
        <div className="action-buttons">
          <a className="button button-primary" href={mapyUrl} target="_blank" rel="noreferrer">
            <span aria-hidden="true">↗</span> Otvori u Mapy.com
          </a>
          <button className="button button-secondary" onClick={() => downloadGpx(spot)}>
            <span aria-hidden="true">↓</span> Preuzmi GPX
          </button>
        </div>

        {profile && (
          <form className="report-form" onSubmit={(event) => void submitReport(event)}>
            <h3>Dodaj izvještaj s terena</h3>
            <textarea
              value={commentText}
              onChange={(event) => setCommentText(event.target.value)}
              placeholder="Podijeli zapažanje o lokaciji…"
              rows={3}
              aria-label="Tekst izvještaja"
            />
            <label className="visit-checkbox">
              <input type="checkbox" checked={isVisit} onChange={(event) => setIsVisit(event.target.checked)} />
              <span>Bio/la sam na lokaciji</span>
            </label>
            {isVisit && (
              <label className="form-field">
                <span>Što si našao/la? *</span>
                <select required value={suggestedStatus} onChange={(event) => setSuggestedStatus(event.target.value as VisitStatus)}>
                  {Object.entries(VISIT_STATUS_LABEL).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
                </select>
              </label>
            )}
            <div className="photo-upload-row">
              <label className="photo-picker">
                <input type="file" accept="image/*" multiple onChange={(event) => void handlePhotoChange(event)} disabled={photos.length >= 3} />
                + Priloži slike ({photos.length}/3)
              </label>
              <span>Slike se komprimiraju prije prijenosa</span>
            </div>
            {photos.length > 0 && (
              <div className="upload-previews">
                {photos.map((photo, index) => (
                  <div className="upload-preview" key={photo.preview}>
                    <img src={photo.preview} alt={`Pregled slike ${index + 1}`} />
                    <button type="button" onClick={() => removePhoto(index)} aria-label="Ukloni sliku">×</button>
                  </div>
                ))}
              </div>
            )}
            {reportError && <p className="inline-error">{reportError}</p>}
            <button type="submit" className="button button-primary report-submit" disabled={submitting}>
              {submitting ? 'Slanje izvještaja…' : 'Objavi izvještaj'}
            </button>
          </form>
        )}

        {profile?.is_admin && (
          <section className="admin-spot-tools">
            <h3>Alati Lovca</h3>
            {!spot.is_verified && spot.status !== 'unexplored' && (
              <button
                className="button verify-button"
                disabled={adminBusy}
                onClick={() => void updateSpot({ is_verified: true })}
              >
                Potvrdi status
              </button>
            )}
            <label className="form-field">
              <span>Status</span>
              <select value={editStatus} onChange={(event) => setEditStatus(event.target.value as SpotStatus)}>
                {Object.entries(STATUS_META).map(([value, meta]) => <option value={value} key={value}>{meta.label}</option>)}
              </select>
            </label>
            <label className="visit-checkbox">
              <input type="checkbox" checked={editVerified} onChange={(event) => setEditVerified(event.target.checked)} />
              <span>Verificirano</span>
            </label>
            <label className="form-field">
              <span>Opis lokacije</span>
              <textarea rows={3} value={editDescription} onChange={(event) => setEditDescription(event.target.value)} />
            </label>
            <button
              className="button button-secondary report-submit"
              disabled={adminBusy}
              onClick={() => void updateSpot({ status: editStatus, is_verified: editVerified, description: editDescription })}
            >
              Spremi izmjene
            </button>
            <button className="button delete-button report-submit" disabled={adminBusy} onClick={() => void deleteSpot()}>
              Obriši točku
            </button>
            {adminError && <p className="inline-error">{adminError}</p>}
          </section>
        )}

        <section className="comments-section">
          <div className="section-title">
            <h3>Bilješke s terena</h3>
            {!commentsLoading && <span className="comment-count">{comments.length}</span>}
          </div>
          {commentsLoading ? (
            <p className="muted-message">Učitavanje komentara…</p>
          ) : commentsError ? (
            <p className="error-message">{commentsError}</p>
          ) : comments.length === 0 ? (
            <div className="empty-comments"><span>⌁</span><p>Još nema bilješki za ovu lokaciju.</p></div>
          ) : (
            <div className="comment-list">
              {comments.map((comment) => {
                const commentPhotos = getPhotoUrls(comment.photo_urls);
                return (
                  <article className="comment-card" key={comment.id}>
                    <div className="comment-meta">
                      <strong>{profileName(comment.profiles) || 'Anonimni istraživač'}</strong>
                      {comment.created_at && <time>{new Date(comment.created_at).toLocaleDateString('hr-HR')}</time>}
                      {comment.user_id === profile?.id && editingReportId !== comment.id && (
                        <button type="button" className="report-edit-button" onClick={() => setEditingReportId(comment.id)}>Uredi</button>
                      )}
                    </div>
                    {comment.is_visit && (
                      <span className="visit-report-badge">
                        Terenski posjet · {comment.suggested_status ? VISIT_STATUS_LABEL[comment.suggested_status] : 'Nalaz nije naveden'}
                      </span>
                    )}
                    {comment.body && <p>{comment.body}</p>}
                    {commentPhotos.length > 0 && (
                      <div className="photo-grid">
                        {commentPhotos.map((url, index) => (
                          <button type="button" onClick={() => onImageOpen(url)} key={`${url}-${index}`} aria-label="Otvori sliku uvećano">
                            <img src={url} alt={`Fotografija s lokacije ${spot.name}`} loading="lazy" />
                          </button>
                        ))}
                      </div>
                    )}
                    {profile && editingReportId === comment.id && (
                      <ReportEditor
                        key={comment.id}
                        report={comment}
                        userId={profile.id}
                        onCancel={() => setEditingReportId(null)}
                        onSaved={(updated) => {
                          setComments((current) => current.map((item) => item.id === updated.id ? updated : item));
                          setEditingReportId(null);
                          void onRefresh();
                        }}
                      />
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </aside>
  );
}

function authErrorMessage(
  message: string,
  code?: string,
  action: 'login' | 'register' | 'recovery' | 'recovery-email' = 'login',
) {
  const detail = `${code ?? ''} ${message}`.toLowerCase();
  if (detail.includes('over_email_send_rate_limit') || detail.includes('over_request_rate_limit') || detail.includes('rate limit')) {
    return 'Previše zahtjeva. Pričekaj malo pa pokušaj ponovno.';
  }
  if (detail.includes('invalid login credentials') || code === 'invalid_credentials') return 'Pogrešan email ili lozinka.';
  if (detail.includes('user already registered') || detail.includes('already been registered') || code === 'user_already_exists') {
    return 'Korisnik s tim emailom već postoji.';
  }
  if (detail.includes('at least 6 characters') || detail.includes('should be at least') || code === 'weak_password') {
    return 'Lozinka mora imati najmanje 6 znakova.';
  }
  if (detail.includes('invalid email') || code === 'email_address_invalid') return 'Email adresa nije valjana.';
  if (action === 'recovery-email') return 'Poveznicu za oporavak nije moguće poslati. Pokušaj ponovno.';
  if (action === 'recovery') return 'Lozinku nije moguće promijeniti. Zatraži novu poveznicu i pokušaj ponovno.';
  return action === 'register'
    ? 'Registracija nije uspjela. Provjeri podatke i pokušaj ponovno.'
    : 'Prijava nije uspjela. Provjeri podatke i pokušaj ponovno.';
}

function AuthModal({
  onClose,
  onAuthenticated,
  initialMode,
}: {
  onClose: () => void;
  onAuthenticated: (userId: string, profileError?: string) => Promise<void>;
  initialMode: 'login' | 'recovery';
}) {
  const [mode, setMode] = useState<AuthModalMode>(initialMode);
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [recoveredUserId, setRecoveredUserId] = useState('');

  useEffect(() => {
    if (initialMode === 'recovery') setMode('recovery');
  }, [initialMode]);

  function switchMode(nextMode: AuthModalMode) {
    setMode(nextMode);
    setError('');
    setMessage('');
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase) {
      setError('Povezivanje sa Supabaseom nije konfigurirano.');
      return;
    }
    if (mode === 'forgot') {
      setBusy(true);
      setError('');
      setMessage('');
      const { error: recoveryError } = await supabase.auth.resetPasswordForEmail(email.trim(), {
        redirectTo: window.location.origin,
      });
      if (recoveryError) {
        setError(authErrorMessage(recoveryError.message, recoveryError.code, 'recovery-email'));
      } else {
        setMessage('Ako račun s tom adresom postoji, poslat ćemo poveznicu za postavljanje nove lozinke.');
      }
      setBusy(false);
      return;
    }
    if (mode === 'recovery') {
      if (password.length < 6) {
        setError('Lozinka mora imati najmanje 6 znakova.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Lozinke se ne podudaraju.');
        return;
      }
      setBusy(true);
      setError('');
      const { data, error: recoveryError } = await supabase.auth.updateUser({ password });
      if (recoveryError) {
        setError(authErrorMessage(recoveryError.message, recoveryError.code, 'recovery'));
        setBusy(false);
      } else if (data.user) {
        setRecoveredUserId(data.user.id);
        setPassword('');
        setConfirmPassword('');
        setMessage('Lozinka je promijenjena.');
        setMode('recovery-done');
        setBusy(false);
      } else {
        setError('Lozinku nije moguće promijeniti. Zatraži novu poveznicu i pokušaj ponovno.');
        setBusy(false);
      }
      return;
    }
    if (mode === 'register' && !displayName.trim()) {
      setError('Unesi nadimak.');
      return;
    }
    if (mode === 'register' && password !== confirmPassword) {
      setError('Lozinke se ne podudaraju.');
      return;
    }
    setBusy(true);
    setError('');
    setMessage('');
    if (mode === 'login') {
      const { data, error: authError } = await supabase.auth.signInWithPassword({
        email: email.trim(),
        password,
      });
      if (authError) {
        setError(authErrorMessage(authError.message, authError.code));
        setBusy(false);
      } else if (data.user) {
        await onAuthenticated(data.user.id);
      } else {
        setError('Prijava nije uspjela. Pokušaj ponovno.');
        setBusy(false);
      }
      return;
    }

    const { data, error: authError } = await supabase.auth.signUp({
      email: email.trim(),
      password,
      options: { data: { display_name: displayName.trim() } },
    });
    if (authError) {
      setError(authErrorMessage(authError.message, authError.code, 'register'));
      setBusy(false);
      return;
    }
    if (!data.user || !data.session) {
      setError('Registracija nije dovršila prijavu. Provjeri postavke potvrde e-pošte i pokušaj ponovno.');
      setBusy(false);
      return;
    }
    const { data: updatedProfile, error: profileUpdateError } = await supabase
      .from('profiles')
      .update({ display_name: displayName.trim() })
      .eq('id', data.user.id)
      .select('id')
      .maybeSingle();
    if (profileUpdateError) {
      await onAuthenticated(
        data.user.id,
        `Registracija je uspjela, ali nadimak nije moguće spremiti: ${profileUpdateError.message}`,
      );
      return;
    }
    if (!updatedProfile) {
      await onAuthenticated(
        data.user.id,
        'Registracija je uspjela, ali profilni redak ne postoji. U Supabaseu treba omogućiti automatsko stvaranje profila za novog korisnika.',
      );
      return;
    }
    await onAuthenticated(data.user.id);
  }

  const title = mode === 'login' ? 'Prijava'
    : mode === 'register' ? 'Registracija'
      : mode === 'forgot' ? 'Zaboravljena lozinka'
        : mode === 'recovery' ? 'Postavi novu lozinku'
          : 'Lozinka promijenjena';

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="dialog-card auth-dialog" role="dialog" aria-modal="true" aria-labelledby="auth-title">
        <button type="button" className="icon-button dialog-close" onClick={onClose} aria-label="Zatvori">×</button>
        <span className="dialog-kicker">{mode === 'recovery' ? 'OPORAVAK RAČUNA' : 'DOBRODOŠLI NA TEREN'}</span>
        <h2 id="auth-title">{title}</h2>
        {(mode === 'login' || mode === 'register') && (
          <div className="auth-mode-tabs" role="tablist" aria-label="Način autentifikacije">
            <button type="button" role="tab" disabled={busy} aria-selected={mode === 'login'} className={mode === 'login' ? 'active' : ''} onClick={() => switchMode('login')}>Prijava</button>
            <button type="button" role="tab" disabled={busy} aria-selected={mode === 'register'} className={mode === 'register' ? 'active' : ''} onClick={() => switchMode('register')}>Registracija</button>
          </div>
        )}
        {mode === 'recovery-done' ? (
          <>
            <p className="auth-success" role="status">{message}</p>
            <button className="button button-primary dialog-submit" disabled={!recoveredUserId} onClick={() => void onAuthenticated(recoveredUserId)}>Nastavi</button>
          </>
        ) : (
          <form onSubmit={(event) => void submit(event)}>
          {mode === 'register' && (
            <label className="form-field">
              <span>Nadimak</span>
              <input autoComplete="nickname" required maxLength={60} value={displayName} onChange={(event) => { setDisplayName(event.target.value); setError(''); }} />
            </label>
          )}
          {(mode === 'login' || mode === 'register' || mode === 'forgot') && (
            <label className="form-field">
              <span>Email</span>
              <input type="email" autoComplete="email" required value={email} onChange={(event) => { setEmail(event.target.value); setError(''); }} placeholder="ime@primjer.hr" />
            </label>
          )}
          {(mode === 'login' || mode === 'register' || mode === 'recovery') && (
            <label className="form-field">
              <span>{mode === 'recovery' ? 'Nova lozinka' : 'Lozinka'}</span>
              <input
                type="password"
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                minLength={mode === 'login' ? undefined : 6}
                required
                value={password}
                onInvalid={(event) => {
                  if (event.currentTarget.validity.tooShort) setError('Lozinka mora imati najmanje 6 znakova.');
                }}
                onChange={(event) => { setPassword(event.target.value); setError(''); }}
              />
            </label>
          )}
          {(mode === 'register' || mode === 'recovery') && (
            <label className="form-field">
              <span>Potvrdi lozinku</span>
              <input type="password" autoComplete="new-password" minLength={6} required value={confirmPassword} onInvalid={(event) => {
                if (event.currentTarget.validity.tooShort) setError('Lozinka mora imati najmanje 6 znakova.');
              }} onChange={(event) => { setConfirmPassword(event.target.value); setError(''); }} />
            </label>
          )}
          {mode === 'login' && (
            <button type="button" className="auth-text-button" onClick={() => switchMode('forgot')}>Zaboravljena lozinka?</button>
          )}
          {error && <p className="inline-error" role="alert">{error}</p>}
          {message && <p className="auth-success" role="status">{message}</p>}
          <button className="button button-primary dialog-submit" disabled={busy}>
            {busy ? 'Obrada…'
              : mode === 'login' ? 'Prijava'
                : mode === 'register' ? 'Registracija'
                  : mode === 'forgot' ? 'Pošalji poveznicu'
                    : 'Spremi novu lozinku'}
          </button>
          {mode === 'forgot' && (
            <button type="button" className="auth-text-button" onClick={() => switchMode('login')}>Natrag na prijavu</button>
          )}
        </form>
        )}
      </section>
    </div>
  );
}

function AddSpotModal({
  userId,
  spots,
  isAdmin,
  onClose,
  onRequestAdmin,
  onSaved,
}: {
  userId: string;
  spots: Spot[];
  isAdmin: boolean;
  onClose: () => void;
  onRequestAdmin: () => void;
  onSaved: () => Promise<void>;
}) {
  const [latitude, setLatitude] = useState('');
  const [longitude, setLongitude] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [status, setStatus] = useState<SpotStatus>('unexplored');
  const [verified, setVerified] = useState(true);
  const [accuracy, setAccuracy] = useState<number | null>(null);
  const [confirmNearby, setConfirmNearby] = useState(false);
  const [saving, setSaving] = useState(false);
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState('');

  const lat = parseCoordinate(latitude, -90, 90);
  const lon = parseCoordinate(longitude, -180, 180);
  const nearbyName = lat !== null && lon !== null ? nearbySpotName(lat, lon, spots) : null;

  function updateLatitude(value: string) {
    const pair = value.trim().match(/^([-+]?\d+(?:\.\d+)?)\s*[,;]\s*([-+]?\d+(?:\.\d+)?)$/);
    if (pair) {
      setLatitude(pair[1]);
      setLongitude(pair[2]);
    } else {
      setLatitude(value);
    }
    setConfirmNearby(false);
    setError('');
  }

  function useCurrentLocation() {
    if (!navigator.geolocation) {
      setError('Ovaj preglednik ne podržava geolokaciju.');
      return;
    }
    setLocating(true);
    setError('');
    let fallbackStarted = false;
    const handleError = (locationError: GeolocationPositionError) => {
      if (locationError.code === locationError.TIMEOUT && !fallbackStarted) {
        fallbackStarted = true;
        getLocation(false);
        return;
      }
      setError(locationError.code === locationError.PERMISSION_DENIED
        ? 'Pristup lokaciji je odbijen. Omogući lokaciju u postavkama preglednika.'
        : locationError.code === locationError.POSITION_UNAVAILABLE
          ? 'Trenutno nije moguće odrediti GPS lokaciju.'
          : locationError.code === locationError.TIMEOUT
            ? 'Isteklo je vrijeme čekanja na GPS signal. Pokušaj ponovno.'
            : 'Lokaciju nije moguće odrediti. Pokušaj ponovno.');
      setLocating(false);
    };
    function getLocation(enableHighAccuracy: boolean) {
      navigator.geolocation.getCurrentPosition(
        (position) => {
          setLatitude(String(position.coords.latitude));
          setLongitude(String(position.coords.longitude));
          setAccuracy(position.coords.accuracy);
          setConfirmNearby(false);
          setLocating(false);
        },
        handleError,
        { enableHighAccuracy, timeout: 15000, maximumAge: 10000 },
      );
    }
    getLocation(true);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase || lat === null || lon === null) {
      setError('Unesi valjane GPS koordinate.');
      return;
    }
    if (nearbyName && !confirmNearby) {
      setConfirmNearby(false);
      setError('Potvrdi da ipak želiš spremiti točku koja je blizu postojeće.');
      return;
    }
    setSaving(true);
    setError('');
    const { error: saveError } = await supabase.from('spots').insert({
      name: name.trim(),
      lat,
      lon,
      description: description.trim() || null,
      status,
      is_verified: isAdmin && status !== 'unexplored' && verified,
      approved: true,
      created_by: userId,
    });
    if (saveError) {
      setError(`Točku nije moguće spremiti: ${saveError.message}`);
      setSaving(false);
      return;
    }
    await onSaved();
    onClose();
  }

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="dialog-card add-spot-dialog" role="dialog" aria-modal="true" aria-labelledby="add-spot-title">
        <button type="button" className="icon-button dialog-close" onClick={onClose} aria-label="Zatvori">×</button>
        <span className="dialog-kicker">GPS KOORDINATE</span>
        <h2 id="add-spot-title">Dodaj točku</h2>
        <form onSubmit={(event) => void submit(event)}>
          <div className="coordinate-fields">
            <label className="form-field">
              <span>Lat *</span>
              <input inputMode="decimal" required value={latitude} onChange={(event) => updateLatitude(event.target.value)} placeholder="45.89123" />
            </label>
            <label className="form-field">
              <span>Lon *</span>
              <input inputMode="decimal" required value={longitude} onChange={(event) => { setLongitude(event.target.value); setConfirmNearby(false); setError(''); }} placeholder="15.94210" />
            </label>
          </div>
          <p className="coordinate-hint">Možeš zalijepiti par „lat, lon” u polje Lat.</p>
          <button type="button" className="button button-secondary location-button" onClick={useCurrentLocation} disabled={locating}>
            {locating ? 'Dohvaćam lokaciju…' : 'Uzmi moju trenutnu lokaciju'}
          </button>
          {accuracy !== null && <p className="gps-accuracy">Točnost: ±{Math.round(accuracy)} m</p>}
          {lat !== null && lon !== null && (
            <div className="coordinate-preview" aria-label="Pregled unesene lokacije na karti">
              <MapContainer
                key={`${lat}-${lon}`}
                center={[lat, lon]}
                zoom={16}
                zoomControl={false}
                dragging={false}
                scrollWheelZoom={false}
                doubleClickZoom={false}
                touchZoom={false}
                boxZoom={false}
                keyboard={false}
                preferCanvas={true}
              >
                <TileLayer url={TILE_LAYERS.topo.url} attribution={TILE_LAYERS.topo.attribution} />
                <CircleMarker center={[lat, lon]} radius={7} interactive={false} pathOptions={{ color: '#fff', weight: 2, fillColor: '#c85c45', fillOpacity: 1 }} />
              </MapContainer>
            </div>
          )}
          {nearbyName && (
            <div className="nearby-warning" role="status">
              Već postoji točka „{nearbyName}” unutar 15 m.
              <label className="visit-checkbox">
                <input type="checkbox" checked={confirmNearby} onChange={(event) => setConfirmNearby(event.target.checked)} />
                <span>Svejedno spremi ovu točku</span>
              </label>
            </div>
          )}
          <label className="form-field"><span>Naziv točke *</span><input required maxLength={100} value={name} onChange={(event) => setName(event.target.value)} /></label>
          <label className="form-field"><span>Kratki opis</span><textarea rows={2} maxLength={500} value={description} onChange={(event) => setDescription(event.target.value)} /></label>
          <label className="form-field">
            <span>Status lokacije</span>
            <select value={status} onChange={(event) => setStatus(event.target.value as SpotStatus)}>
              {Object.entries(STATUS_META).map(([value, meta]) => <option value={value} key={value}>{meta.label}</option>)}
            </select>
          </label>
          {isAdmin && status !== 'unexplored' && (
            <label className="visit-checkbox">
              <input type="checkbox" checked={verified} onChange={(event) => setVerified(event.target.checked)} />
              <span>Verificirano</span>
            </label>
          )}
          {error && <p className="inline-error">{error}</p>}
          <button className="button button-primary report-submit" disabled={saving || locating || (Boolean(nearbyName) && !confirmNearby)}>
            {saving ? 'Spremanje…' : 'Spremi točku'}
          </button>
        </form>
        {!isAdmin && (
          <div className="admin-request-note">
            Radiš s LiDAR-om i želiš uvoziti .gpx ili .txt datoteke?
            <button type="button" onClick={onRequestAdmin}>Zatraži status Lovca</button>
          </div>
        )}
      </section>
    </div>
  );
}

function AdminRequestModal({ userId, onClose }: { userId: string; onClose: () => void }) {
  const [request, setRequest] = useState<AdminRequest | null>(null);
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loadFailed, setLoadFailed] = useState(false);

  const loadRequest = useCallback(async () => {
    setLoadFailed(false);
    if (!supabase) {
      setError('Povezivanje sa Supabaseom nije konfigurirano.');
      setLoadFailed(true);
      setLoading(false);
      return;
    }
    const { data, error: loadError } = await supabase
      .from('admin_requests')
      .select('id, user_id, message, status, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (loadError) {
      setError(`Zahtjev nije moguće učitati: ${loadError.message}`);
      setLoadFailed(true);
    } else {
      setError('');
      setRequest(data as AdminRequest | null);
    }
    setLoading(false);
  }, [userId]);

  useEffect(() => {
    void loadRequest();
  }, [loadRequest]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase) {
      setError('Povezivanje sa Supabaseom nije konfigurirano.');
      return;
    }
    setBusy(true);
    setError('');
    const { error: insertError } = await supabase.from('admin_requests').insert({
      user_id: userId,
      message: message.trim(),
    });
    if (insertError) {
      setError(`Zahtjev nije moguće poslati: ${insertError.message}`);
      setBusy(false);
      return;
    }
    await loadRequest();
    setBusy(false);
  }

  const statusText = request?.status === 'pending'
    ? 'Zahtjev je poslan i čeka pregled.'
    : request?.status === 'rejected'
      ? 'Zahtjev je odbijen.'
      : 'Zahtjev je odobren.';

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="dialog-card" role="dialog" aria-modal="true" aria-labelledby="admin-request-title">
        <button type="button" className="icon-button dialog-close" onClick={onClose} aria-label="Zatvori">×</button>
        <span className="dialog-kicker">DODATNE MOGUĆNOSTI</span>
        <h2 id="admin-request-title">Zatraži status Lovca</h2>
        {loading ? <p className="muted-message">Provjera zahtjeva…</p> : request ? (
          <p className="request-status">{statusText}</p>
        ) : loadFailed ? (
          <div><p className="inline-error">{error}</p><button className="button button-secondary dialog-submit" onClick={() => void loadRequest()}>Pokušaj ponovno</button></div>
        ) : (
          <form onSubmit={(event) => void submit(event)}>
            <label className="form-field">
              <span>Zašto tražiš pristup?</span>
              <textarea required rows={4} maxLength={1000} value={message} onChange={(event) => setMessage(event.target.value)} placeholder="Npr. pregledavam LiDAR listove / imam GPX točke" />
            </label>
            {error && <p className="inline-error">{error}</p>}
            <button className="button button-primary dialog-submit" disabled={busy}>{busy ? 'Slanje…' : 'Pošalji zahtjev'}</button>
          </form>
        )}
        {error && request && <p className="inline-error">{error}</p>}
      </section>
    </div>
  );
}

function AdminModal({
  onClose,
  onSelectSpot,
  onRefresh,
  createdBy,
  spots,
  reviewersBySpot,
}: {
  onClose: () => void;
  onSelectSpot: (spot: Spot) => void;
  onRefresh: () => Promise<void>;
  createdBy: string;
  spots: Spot[];
  reviewersBySpot: Record<string, string[]>;
}) {
  const [unapproved, setUnapproved] = useState<Spot[]>([]);
  const [recentVisits, setRecentVisits] = useState<Spot[]>([]);
  const [adminRequests, setAdminRequests] = useState<AdminRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<Spot['id'] | null>(null);
  const [busyRequestId, setBusyRequestId] = useState<AdminRequest['id'] | null>(null);
  const [importPoints, setImportPoints] = useState<ImportPoint[]>([]);
  const [importStatus, setImportStatus] = useState<SpotStatus>('unexplored');
  const [importVerified, setImportVerified] = useState(true);
  const [importDescription, setImportDescription] = useState('');
  const [importProgress, setImportProgress] = useState<{ completed: number; total: number } | null>(null);
  const [importError, setImportError] = useState('');
  const [importing, setImporting] = useState(false);

  const loadAdminData = useCallback(async () => {
    if (!supabase) return;
    setLoading(true);
    const [pendingResult, recentResult, requestsResult] = await Promise.all([
      supabase.from('spots_with_stats').select('*').eq('approved', false).order('name'),
      supabase.from('spots_with_stats').select('*').eq('is_verified', false).gt('visit_count', 0).order('visit_count', { ascending: false }),
      supabase.from('admin_requests').select('id, user_id, message, status, created_at, profiles(display_name)').eq('status', 'pending').order('created_at', { ascending: true }),
    ]);
    if (pendingResult.error || recentResult.error || requestsResult.error) {
      setError(`Administratorski popis nije moguće učitati: ${pendingResult.error?.message ?? recentResult.error?.message ?? requestsResult.error?.message}`);
    } else {
      setError('');
      setUnapproved((pendingResult.data ?? []) as Spot[]);
      setRecentVisits((recentResult.data ?? []) as Spot[]);
      setAdminRequests((requestsResult.data ?? []) as AdminRequest[]);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadAdminData();
  }, [loadAdminData]);

  async function moderateSpot(spot: Spot, action: 'approve' | 'delete') {
    if (!supabase) return;
    if (action === 'delete' && !window.confirm(`Želite li obrisati točku „${spot.name}”?`)) return;
    setBusyId(spot.id);
    const result = action === 'approve'
      ? await supabase.from('spots').update({ approved: true }).eq('id', spot.id)
      : await supabase.from('spots').delete().eq('id', spot.id);
    if (result.error) {
      setError(`Nije moguće ${action === 'approve' ? 'odobriti' : 'obrisati'} točku: ${result.error.message}`);
    } else {
      await Promise.all([loadAdminData(), onRefresh()]);
    }
    setBusyId(null);
  }

  async function moderateRequest(request: AdminRequest, status: 'approved' | 'rejected') {
    if (!supabase) return;
    setBusyRequestId(request.id);
    const { error: updateError } = await supabase.from('admin_requests').update({ status }).eq('id', request.id);
    if (updateError) {
      setError(`Zahtjev nije moguće ${status === 'approved' ? 'odobriti' : 'odbiti'}: ${updateError.message}`);
      setBusyRequestId(null);
      return;
    }
    await loadAdminData();
    setBusyRequestId(null);
  }

  async function parseImport(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setImportError('');
    setImportPoints([]);
    setImportStatus('unexplored');
    setImportVerified(true);
    setImportDescription('');
    setImportProgress(null);
    try {
      const fileText = await file.text();
      let rawPoints: Omit<ImportPoint, 'included' | 'nearbySpotName'>[] = [];
      if (file.name.toLowerCase().endsWith('.gpx')) {
        const documentXml = new DOMParser().parseFromString(fileText, 'application/xml');
        if (documentXml.querySelector('parsererror')) throw new Error('GPX datoteka sadrži neispravan XML.');
        rawPoints = Array.from(documentXml.getElementsByTagNameNS('*', 'wpt')).map((waypoint, index) => {
          const latValue = Number(waypoint.getAttribute('lat'));
          const lonValue = Number(waypoint.getAttribute('lon'));
          if (!Number.isFinite(latValue) || !Number.isFinite(lonValue) || latValue < -90 || latValue > 90 || lonValue < -180 || lonValue > 180) {
            throw new Error(`Neispravne koordinate GPX točke ${index + 1}.`);
          }
          const childText = (tag: string) => Array.from(waypoint.children).find((child) => child.localName === tag)?.textContent?.trim() ?? '';
          const elevationText = childText('ele');
          const elevation = elevationText ? Number(elevationText) : null;
          if (elevationText && !Number.isFinite(elevation)) throw new Error(`Neispravna visina GPX točke ${index + 1}.`);
          const parsedName = parseNameAndLidarRating(childText('name'), `Uvezena točka ${index + 1}`);
          return {
            ...parsedName,
            lat: latValue,
            lon: lonValue,
            elevation,
            description: childText('desc') || childText('cmt') || null,
          };
        });
        if (rawPoints.length === 0) throw new Error('GPX datoteka ne sadrži nijednu <wpt> točku.');
      } else if (file.name.toLowerCase().endsWith('.txt')) {
        rawPoints = fileText.split(/\r?\n/).flatMap((line, index) => {
          const trimmed = line.trim();
          if (!trimmed) return [];
          const semicolonCount = (trimmed.match(/;/g) || []).length;
          const tabCount = (trimmed.match(/\t/g) || []).length;
          const separator = trimmed.includes(',')
            ? ','
            : semicolonCount >= 3
              ? ';'
              : tabCount >= 3
                ? '\t'
                : ' ';
          const columns = separator === ' ' ? trimmed.split(/\s+/) : trimmed.split(separator);
          const coordinateColumns = columns.slice(-3);
          const values = coordinateColumns.map((column) => Number.parseFloat(column.trim()));
          if (values.length !== 3 || !values.every(Number.isFinite)) {
            if (rawPoints.length === 0) return [];
            const xValue = coordinateColumns.at(-3)?.trim() || 'nedostaje';
            const yValue = coordinateColumns.at(-2)?.trim() || 'nedostaje';
            throw new Error(`Neispravne koordinate u retku ${index + 1} (X: „${xValue}”, Y: „${yValue}”).`);
          }
          const parsedName = parseNameAndLidarRating(columns.slice(0, -3).join(separator), `Točka ${index + 1}`);
          const [x, y, z] = values;
          if (x < 250000 || x > 750000 || y < 4700000 || y > 5160000) {
            throw new Error(`Koordinate X/Y u retku ${index + 1} izvan su očekivanog raspona za EPSG:3765 (X: ${x}, Y: ${y}). Vjerojatno nedostaje Global Shift.`);
          }
          const [lon, lat] = proj4(EPSG_3765, 'EPSG:4326', [x, y]);
          if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
            throw new Error(`Koordinate u retku ${index + 1} nisu valjane.`);
          }
          return [{ ...parsedName, lat, lon, elevation: z, description: null }];
        });
        if (rawPoints.length === 0) throw new Error('Datoteka ne sadrži točke formata Name, X, Y, Z.');
      } else {
        throw new Error('Odaberi .txt ili .gpx datoteku.');
      }
      setImportPoints(rawPoints.map((point) => ({
        ...point,
        included: true,
        nearbySpotName: nearbySpotName(point.lat, point.lon, spots),
      })));
    } catch (error) {
      setImportError(error instanceof Error ? error.message : 'Datoteku nije moguće obraditi.');
    }
  }

  async function saveImport() {
    const selectedPoints = importPoints.filter((point) => point.included);
    if (!supabase || selectedPoints.length === 0) return;
    setImporting(true);
    setImportError('');
    const records = selectedPoints.map((point) => ({
      name: point.name,
      lidar_rating: point.lidar_rating,
      lat: point.lat,
      lon: point.lon,
      elevation: point.elevation,
      description: point.description || importDescription.trim() || null,
      created_by: createdBy,
      status: importStatus,
      is_verified: importStatus !== 'unexplored' && importVerified,
      approved: true,
    }));
    const batchSize = 75;
    let completed = 0;
    setImportProgress({ completed, total: records.length });
    try {
      for (let offset = 0; offset < records.length; offset += batchSize) {
        const batch = records.slice(offset, offset + batchSize);
        const { error: saveError } = await supabase.from('spots').insert(batch);
        if (saveError) {
          const imported = new Set(selectedPoints.slice(0, completed));
          if (completed > 0) {
            setImportPoints((current) => current.map((point) => imported.has(point) ? { ...point, included: false } : point));
            setImportError(`Uvezeno ${completed} od ${records.length} točaka. Preostale su označene za nastavak. Pogreška: ${saveError.message}`);
            await onRefresh();
          } else {
            setImportError(`Uvoz nije uspio: ${saveError.message}`);
          }
          return;
        }
        completed += batch.length;
        setImportProgress({ completed, total: records.length });
      }
      setImportPoints([]);
      setImportError('');
      await onRefresh();
    } finally {
      setImporting(false);
      setImportProgress(null);
    }
  }

  return (
    <div className="modal-backdrop admin-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="dialog-card admin-dialog" role="dialog" aria-modal="true" aria-labelledby="admin-title">
        <div className="admin-dialog-heading">
          <div><span className="dialog-kicker">ALATI LOVACA</span><h2 id="admin-title">Lovci</h2></div>
          <button className="icon-button dialog-close" onClick={onClose} aria-label="Zatvori">×</button>
        </div>
        {loading ? <p className="muted-message">Učitavanje administrativnih popisa…</p> : error && <p className="inline-error">{error}</p>}
        <div className="admin-lists">
          <section className="admin-list-section">
            <div className="section-title"><h3>Točke na čekanju</h3><span className="comment-count">{unapproved.length}</span></div>
            {unapproved.length === 0 ? <p className="muted-message">Nema točaka za odobravanje.</p> : (
              <div className="admin-spot-list">
                {unapproved.map((spot) => (
                  <article className="admin-list-item" key={spot.id}>
                    <button className="admin-spot-name" onClick={() => onSelectSpot(spot)}>
                      <strong>{spot.name}</strong>
                      <span>{formatCoordinates(spot.lat)}, {formatCoordinates(spot.lon)}</span>
                      <span className="admin-spot-attribution">{addedByLabel(spot)}</span>
                      {reviewerLabel(spot, reviewersBySpot[String(spot.id)]) && (
                        <span className="admin-spot-attribution">{reviewerLabel(spot, reviewersBySpot[String(spot.id)])}</span>
                      )}
                    </button>
                    <div className="admin-item-actions">
                      <button disabled={busyId === spot.id} onClick={() => void moderateSpot(spot, 'approve')}>Odobri</button>
                      <button className="danger-link" disabled={busyId === spot.id} onClick={() => void moderateSpot(spot, 'delete')}>Obriši</button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
          <section className="admin-list-section">
            <div className="section-title"><h3>Nedavne neverificirane posjete</h3><span className="comment-count">{recentVisits.length}</span></div>
            {recentVisits.length === 0 ? <p className="muted-message">Nema neverificiranih točaka s posjetima.</p> : (
              <div className="admin-spot-list">
                {recentVisits.map((spot) => (
                  <button className="admin-recent-item" key={spot.id} onClick={() => onSelectSpot(spot)}>
                    <strong>{spot.name}</strong>
                    <span>{spot.visit_count} posjeta · {spot.status === 'unexplored' ? 'Neistraženo' : STATUS_META[spot.status]?.label}</span>
                    <span className="admin-spot-attribution">{addedByLabel(spot)}</span>
                    {reviewerLabel(spot, reviewersBySpot[String(spot.id)]) && (
                      <span className="admin-spot-attribution">{reviewerLabel(spot, reviewersBySpot[String(spot.id)])}</span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </section>
          <section className="admin-list-section admin-requests-section">
            <div className="section-title">
              <h3>Zahtjevi za Lovce</h3>
              {adminRequests.length > 0 && <span className="comment-count">{adminRequests.length}</span>}
            </div>
            {adminRequests.length === 0 ? <p className="muted-message">Nema zahtjeva na čekanju.</p> : (
              <div className="admin-spot-list">
                {adminRequests.map((request) => {
                  const requesterProfile = Array.isArray(request.profiles) ? request.profiles[0] : request.profiles;
                  return (
                    <article className="admin-request-item" key={request.id}>
                      <strong>{requesterProfile?.display_name || 'Tragač'}</strong>
                      <p>{request.message}</p>
                      <time>{new Date(request.created_at).toLocaleDateString('hr-HR')}</time>
                      <div className="admin-item-actions">
                        <button disabled={busyRequestId === request.id} onClick={() => void moderateRequest(request, 'approved')}>Odobri</button>
                        <button className="danger-link" disabled={busyRequestId === request.id} onClick={() => void moderateRequest(request, 'rejected')}>Odbij</button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </div>
        <section className="admin-import-section">
          <h3>Uvezi CloudCompare .txt ili .gpx</h3>
          <p>.txt: Name, X, Y, Z u EPSG:3765. .gpx: GPX točke (&lt;wpt&gt;) s koordinatama, nazivom i opcionalnim opisom/visinom.</p>
          <label className="photo-picker import-picker">
            <input type="file" accept=".txt,.gpx" onChange={(event) => void parseImport(event)} disabled={importing} />
            Odaberi .txt ili .gpx datoteku
          </label>
          {importError && <p className="inline-error">{importError}</p>}
          {importPoints.length > 0 && (
            <>
              <div className="import-settings">
                <label className="form-field">
                  <span>Početni status za sve uvezene točke</span>
                  <select disabled={importing} value={importStatus} onChange={(event) => setImportStatus(event.target.value as SpotStatus)}>
                    {Object.entries(STATUS_META).map(([value, meta]) => <option value={value} key={value}>{meta.label}</option>)}
                  </select>
                </label>
                {importStatus !== 'unexplored' && (
                  <label className="visit-checkbox">
                    <input type="checkbox" disabled={importing} checked={importVerified} onChange={(event) => setImportVerified(event.target.checked)} />
                    <span>Označi sve kao verificirano</span>
                  </label>
                )}
                <label className="form-field">
                  <span>Zajednička napomena / opis (opcionalno)</span>
                  <textarea rows={2} maxLength={500} disabled={importing} value={importDescription} onChange={(event) => setImportDescription(event.target.value)} placeholder="Koristit će se samo ako točka nema vlastiti opis." />
                </label>
                <p className="import-summary" role="status">
                  Uvoz: <strong>{importPoints.filter((point) => point.included).length}</strong> točaka ·
                  {' '}{STATUS_META[importStatus].label} ·
                  {' '}{importStatus !== 'unexplored' && importVerified ? 'verificirane' : 'neverificirane'}
                </p>
                {importProgress && (
                  <p className="import-progress" role="status">
                    Spremanje: {importProgress.completed} / {importProgress.total} točaka
                  </p>
                )}
              </div>
              <div className="import-table-wrap">
                <table className="import-table">
                  <thead><tr><th>Uvoz</th><th>Naziv</th><th>LiDAR</th><th>Lat</th><th>Lon</th><th>Visina</th><th>Opis / upozorenje</th></tr></thead>
                  <tbody>{importPoints.map((point, index) => (
                    <tr key={`${point.name}-${index}`} className={point.nearbySpotName ? 'import-row-nearby' : undefined}>
                      <td><input type="checkbox" disabled={importing} checked={point.included} aria-label={`Uključi ${point.name}`} onChange={(event) => setImportPoints((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, included: event.target.checked } : item))} /></td>
                      <td>{point.name}</td><td>{point.lidar_rating === null ? '—' : `${point.lidar_rating} / 5`}</td><td>{point.lat.toFixed(5)}</td><td>{point.lon.toFixed(5)}</td><td>{point.elevation ?? '—'}</td>
                      <td>{point.nearbySpotName ? `Unutar 15 m od „${point.nearbySpotName}”` : point.description || importDescription.trim() || '—'}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              <button className="button button-primary report-submit" disabled={importing || !importPoints.some((point) => point.included)} onClick={() => void saveImport()}>
                {importing ? 'Spremanje…' : `Spremi ${importPoints.filter((point) => point.included).length} točaka`}
              </button>
            </>
          )}
        </section>
      </section>
    </div>
  );
}

type ActivityFilter = 'spots' | 'reports' | 'status' | 'leaderboard' | 'posts';
type ActivityStreamFilter = Exclude<ActivityFilter, 'leaderboard' | 'posts'>;
type ActivityDisplayItem = { kind: 'entry'; entry: ActivityLogEntry } | { kind: 'batch'; entries: ActivityLogEntry[] };
type LightboxState = { urls: string[]; index: number };

function isActivityStreamFilter(filter: ActivityFilter): filter is ActivityStreamFilter {
  return filter === 'spots' || filter === 'reports' || filter === 'status';
}

function activityPayload(entry: ActivityLogEntry) {
  return entry.action === 'DELETE' ? entry.old_data : entry.new_data;
}

function activityStatusChanged(entry: ActivityLogEntry) {
  return JSON.stringify(entry.old_data?.status) !== JSON.stringify(entry.new_data?.status);
}

function activityVerificationChanged(entry: ActivityLogEntry) {
  return JSON.stringify(entry.old_data?.is_verified) !== JSON.stringify(entry.new_data?.is_verified);
}

function activitySpotId(entry: ActivityLogEntry) {
  if (entry.table_name === 'spots') return entry.record_id;
  const payload = activityPayload(entry);
  return payload?.spot_id === null || payload?.spot_id === undefined ? null : String(payload.spot_id);
}

function activitySpotName(entry: ActivityLogEntry, spots: Spot[]) {
  const payload = activityPayload(entry);
  if (entry.table_name === 'spots') return typeof payload?.name === 'string' ? payload.name : `Točka ${entry.record_id}`;
  const spotId = activitySpotId(entry);
  return spots.find((spot) => String(spot.id) === spotId)?.name ?? (spotId ? `Točka ${spotId}` : 'nepoznata točka');
}

function activityActor(entry: ActivityLogEntry) {
  const name = entry.actor_name?.trim();
  return entry.actor_id === null ? 'Sustav' : name && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(name) ? name : 'Tragač';
}

function activityTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Nepoznato vrijeme';
  const now = new Date();
  const time = date.toLocaleTimeString('hr-HR', { hour: '2-digit', minute: '2-digit' });
  const elapsed = Math.max(0, now.getTime() - date.getTime());
  if (elapsed < 60_000) return 'upravo';
  if (elapsed < 60 * 60_000) return `prije ${Math.floor(elapsed / 60_000)} min`;
  if (elapsed < 24 * 60 * 60_000 && date.toDateString() === now.toDateString()) {
    return `danas u ${time}`;
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return `jučer u ${time}`;
  return `${date.toLocaleDateString('hr-HR')} u ${time}`;
}

function CommunityPosts({
  isHunter,
  userId,
  onRequestLogin,
}: {
  isHunter: boolean;
  userId: string | null;
  onRequestLogin: () => void;
}) {
  const [posts, setPosts] = useState<CommunityPost[]>([]);
  const [repliesByPost, setRepliesByPost] = useState<Record<string, CommunityPost[]>>({});
  const [draft, setDraft] = useState('');
  const [replyDraft, setReplyDraft] = useState('');
  const [replyingTo, setReplyingTo] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const offsetRef = useRef(0);
  const pageSize = 20;

  async function loadReplies(parentPosts: CommunityPost[]) {
    if (!supabase || parentPosts.length === 0) return;
    const { data, error: loadError } = await supabase
      .from('community_posts')
      .select('id, created_at, author_id, author_name, parent_id, content')
      .in('parent_id', parentPosts.map((post) => post.id))
      .order('created_at', { ascending: true })
      .order('id', { ascending: true });
    if (loadError) throw loadError;
    const grouped: Record<string, CommunityPost[]> = {};
    for (const reply of (data ?? []) as CommunityPost[]) {
      if (reply.parent_id) (grouped[reply.parent_id] ??= []).push(reply);
    }
    setRepliesByPost((current) => ({ ...current, ...grouped }));
  }

  async function loadPosts(reset = false) {
    if (!supabase) {
      setError('Povezivanje sa Supabaseom nije konfigurirano.');
      return;
    }
    if (loading) return;
    setLoading(true);
    setError('');
    if (reset) {
      offsetRef.current = 0;
      setPosts([]);
      setRepliesByPost({});
      setHasMore(true);
    }
    const from = reset ? 0 : offsetRef.current;
    try {
      const { data, error: loadError } = await supabase
        .from('community_posts')
        .select('id, created_at, author_id, author_name, parent_id, content')
        .is('parent_id', null)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, from + pageSize - 1);
      if (loadError) throw loadError;
      const page = (data ?? []) as CommunityPost[];
      await loadReplies(page);
      setPosts((current) => reset ? page : [...current, ...page]);
      offsetRef.current = from + page.length;
      setHasMore(page.length === pageSize);
    } catch (loadError) {
      setError(`Objave nije moguće učitati: ${loadError instanceof Error ? loadError.message : 'nepoznata pogreška'}`);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadPosts(true);
  }, []);

  async function submitPost(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const content = draft.trim();
    if (!supabase || !userId || !content || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      const { error: insertError } = await supabase.from('community_posts').insert({ content });
      if (insertError) throw insertError;
      setDraft('');
      await loadPosts(true);
    } catch (submitError) {
      setError(`Objavu nije moguće spremiti: ${submitError instanceof Error ? submitError.message : 'nepoznata pogreška'}`);
    } finally {
      setSubmitting(false);
    }
  }

  async function submitReply(event: FormEvent<HTMLFormElement>, parentId: string) {
    event.preventDefault();
    const content = replyDraft.trim();
    if (!supabase || !userId || !content || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      const { error: insertError } = await supabase.from('community_posts').insert({ content, parent_id: parentId });
      if (insertError) throw insertError;
      setReplyDraft('');
      setReplyingTo(null);
      await loadReplies(posts.filter((post) => post.id === parentId));
    } catch (submitError) {
      setError(`Odgovor nije moguće spremiti: ${submitError instanceof Error ? submitError.message : 'nepoznata pogreška'}`);
    } finally {
      setSubmitting(false);
    }
  }

  async function deletePost(post: CommunityPost) {
    if (!supabase || (!isHunter && post.author_id !== userId) || !window.confirm('Želiš li obrisati ovu objavu?')) return;
    setDeletingId(post.id);
    setError('');
    try {
      const { error: deleteError } = await supabase.from('community_posts').delete().eq('id', post.id);
      if (deleteError) throw deleteError;
      await loadPosts(true);
    } catch (deleteError) {
      setError(`Objavu nije moguće obrisati: ${deleteError instanceof Error ? deleteError.message : 'nepoznata pogreška'}`);
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <section className="community-posts" aria-label="Objave zajednice">
      {userId ? (
        <form className="community-compose" onSubmit={(event) => void submitPost(event)}>
          <label className="community-compose-label" htmlFor="community-post-content">Nova objava</label>
          <textarea
            id="community-post-content"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="Dogovor za teren, pitanje ili obavijest za ekipu..."
            maxLength={1000}
            rows={3}
            required
          />
          <div className="community-compose-footer">
            <span>{draft.length}/1000</span>
            <button type="submit" className="button button-primary" disabled={submitting || !draft.trim()}>
              {submitting ? 'Objavljivanje…' : 'Objavi'}
            </button>
          </div>
        </form>
      ) : (
        <p className="community-signin-note">Želiš nešto napisati? <button type="button" onClick={onRequestLogin}>Prijavi se</button></p>
      )}
      {error && <p className="activity-error" role="alert">{error}</p>}
      {loading && posts.length === 0 ? <p className="muted-message">Učitavanje objava…</p> : posts.length === 0 ? (
        <div className="empty-comments"><span>✎</span><p>Još nema objava. Pokreni razgovor!</p></div>
      ) : (
        <div className="community-post-list">
          {posts.map((post) => (
            <article className="community-post" key={post.id}>
              <div className="community-post-meta">
                <strong>{post.author_name}</strong>
                <time dateTime={post.created_at}>{activityTime(post.created_at)}</time>
              </div>
              <p className="community-post-content">{post.content}</p>
              <div className="community-post-actions">
                {userId && <button type="button" onClick={() => {
                  setReplyingTo(replyingTo === post.id ? null : post.id);
                  setReplyDraft('');
                }}>{replyingTo === post.id ? 'Odustani' : 'Odgovori'}</button>}
                {(isHunter || post.author_id === userId) && (
                  <button type="button" className="community-delete" disabled={deletingId === post.id} onClick={() => void deletePost(post)}>
                    {deletingId === post.id ? 'Brisanje…' : 'Obriši'}
                  </button>
                )}
              </div>
              {replyingTo === post.id && (
                <form className="community-reply-form" onSubmit={(event) => void submitReply(event, post.id)}>
                  <textarea value={replyDraft} onChange={(event) => setReplyDraft(event.target.value)} maxLength={1000} rows={2} placeholder="Napiši kratak odgovor..." required />
                  <button type="submit" className="button button-primary" disabled={submitting || !replyDraft.trim()}>{submitting ? 'Slanje…' : 'Odgovori'}</button>
                </form>
              )}
              {(repliesByPost[post.id] ?? []).length > 0 && (
                <div className="community-replies">
                  {(repliesByPost[post.id] ?? []).map((reply) => (
                    <div className="community-reply" key={reply.id}>
                      <div className="community-post-meta"><strong>{reply.author_name}</strong><time dateTime={reply.created_at}>{activityTime(reply.created_at)}</time></div>
                      <p className="community-post-content">{reply.content}</p>
                      {(isHunter || reply.author_id === userId) && (
                        <button type="button" className="community-post-action community-delete" disabled={deletingId === reply.id} onClick={() => void deletePost(reply)}>
                          {deletingId === reply.id ? 'Brisanje…' : 'Obriši'}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </article>
          ))}
        </div>
      )}
      {hasMore && (
        <button type="button" className="activity-load-more" disabled={loading} onClick={() => void loadPosts()}>
          {loading ? 'Učitavanje…' : 'Učitaj starije'}
        </button>
      )}
    </section>
  );
}

function activityStatusLabel(value: unknown) {
  if (typeof value !== 'string') return 'nepoznat status';
  return STATUS_META[value as SpotStatus]?.label ?? value;
}

function groupActivity(entries: ActivityLogEntry[]): ActivityDisplayItem[] {
  const groupedIds = new Set<string>();
  const items: ActivityDisplayItem[] = [];

  for (const entry of entries) {
    if (groupedIds.has(entry.id)) continue;
    if (entry.table_name === 'spots' && entry.action === 'INSERT' && entry.actor_id) {
      const firstTimestamp = new Date(entry.created_at).getTime();
      const matches = entries.filter((candidate) => {
        const elapsed = firstTimestamp - new Date(candidate.created_at).getTime();
        return candidate.table_name === 'spots'
          && candidate.action === 'INSERT'
          && candidate.actor_id === entry.actor_id
          && elapsed >= 0
          && elapsed <= 30_000
          && !groupedIds.has(candidate.id);
      });
      if (matches.length > 3) {
        matches.forEach((match) => groupedIds.add(match.id));
        items.push({ kind: 'batch', entries: matches });
        continue;
      }
    }
    items.push({ kind: 'entry', entry });
  }
  return items;
}

function activityFieldLabel(field: string) {
  const labels: Record<string, string> = {
    name: 'Naziv',
    lat: 'Širina',
    lon: 'Dužina',
    elevation: 'Nadmorska visina',
    description: 'Opis',
    status: 'Status',
    is_verified: 'Verificirano',
    approved: 'Odobreno',
    lidar_rating: 'LiDAR ocjena',
    sheet_code: 'DGU list',
    body: 'Tekst',
    is_visit: 'Terenski posjet',
    suggested_status: 'Nalaz',
    photo_urls: 'Fotografije',
  };
  return labels[field] ?? field;
}

function activityValue(field: string, value: unknown) {
  if (value === null || value === undefined || value === '') return '—';
  if (field === 'status') return activityStatusLabel(value);
  if (field === 'suggested_status' && typeof value === 'string') {
    return VISIT_STATUS_LABEL[value as VisitStatus] ?? value;
  }
  if (typeof value === 'boolean') return value ? 'Da' : 'Ne';
  if (Array.isArray(value)) return `${value.length} stavki`;
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function ActivityPage({
  isHunter,
  userId,
  onRequestLogin,
  spots,
  onOpenSpot,
  onOpenImages,
  onRefreshSpots,
}: {
  isHunter: boolean;
  userId: string | null;
  onRequestLogin: () => void;
  spots: Spot[];
  onOpenSpot: (spotId: string) => Promise<string | null>;
  onOpenImages: (urls: string[], index: number) => void;
  onRefreshSpots: () => Promise<void>;
}) {
  const [entriesByFilter, setEntriesByFilter] = useState<Record<ActivityStreamFilter, ActivityLogEntry[]>>({
    spots: [],
    reports: [],
    status: [],
  });
  const [leaderboard, setLeaderboard] = useState<ExplorerLeaderboardEntry[]>([]);
  const [leaderboardLoading, setLeaderboardLoading] = useState(false);
  const [leaderboardError, setLeaderboardError] = useState('');
  const [leaderboardLoaded, setLeaderboardLoaded] = useState(false);
  const [filter, setFilter] = useState<ActivityFilter>('reports');
  const [hasMoreByFilter, setHasMoreByFilter] = useState<Record<ActivityStreamFilter, boolean>>({
    spots: true,
    reports: true,
    status: true,
  });
  const [loadingByFilter, setLoadingByFilter] = useState<Record<ActivityStreamFilter, boolean>>({
    spots: false,
    reports: false,
    status: false,
  });
  const [error, setError] = useState('');
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const [editingReportId, setEditingReportId] = useState<string | null>(null);
  const [currentReportIds, setCurrentReportIds] = useState<Set<string>>(() => new Set());
  const [revertTarget, setRevertTarget] = useState<ActivityLogEntry | null>(null);
  const [reverting, setReverting] = useState(false);
  const offsetsRef = useRef<Record<ActivityStreamFilter, number>>({ spots: 0, reports: 0, status: 0 });
  const loadedFiltersRef = useRef(new Set<ActivityStreamFilter>());
  const loadingFiltersRef = useRef(new Set<ActivityStreamFilter>());
  const pageSize = 50;

  async function loadPage(selectedFilter: ActivityStreamFilter, reset = false) {
    if (loadingFiltersRef.current.has(selectedFilter)) return;
    if (!supabase) {
      setError('Povezivanje sa Supabaseom nije konfigurirano.');
      return;
    }
    loadingFiltersRef.current.add(selectedFilter);
    setLoadingByFilter((current) => ({ ...current, [selectedFilter]: true }));
    setError('');
    if (reset) {
      offsetsRef.current[selectedFilter] = 0;
      setEntriesByFilter((current) => ({ ...current, [selectedFilter]: [] }));
      setHasMoreByFilter((current) => ({ ...current, [selectedFilter]: true }));
      if (selectedFilter === 'reports') setCurrentReportIds(new Set());
    }
    const from = reset ? 0 : offsetsRef.current[selectedFilter];
    try {
      let query = supabase
        .from('activity_log')
        .select('id, created_at, actor_id, actor_name, table_name, record_id, action, old_data, new_data, reverted_at, reverted_by')
        .eq('table_name', selectedFilter === 'reports' ? 'comments' : 'spots')
        .eq('action', selectedFilter === 'status' ? 'UPDATE' : 'INSERT');
      if (selectedFilter === 'reports') {
        query = query.eq('new_data->>is_visit', 'true');
      }
      const { data, error: loadError } = await query
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, from + pageSize - 1);
      if (loadError) {
        setError(`Aktivnost nije moguće učitati: ${loadError.message}`);
      } else {
        let page = (data ?? []) as ActivityLogEntry[];
        if (selectedFilter === 'reports' && page.length > 0) {
          const recordIds = [...new Set(page.map((entry) => entry.record_id))];
          const { data: reports, error: reportsError } = await supabase
            .from('comments')
            .select('id, body, photo_urls, suggested_status, is_visit')
            .in('id', recordIds);
          if (reportsError) {
            setError(`Aktualne izvještaje nije moguće učitati: ${reportsError.message}`);
            return;
          }
          const reportsById = new Map((reports ?? []).map((report) => [String(report.id), report]));
          page = page.map((entry) => {
            const report = reportsById.get(entry.record_id);
            return report
              ? { ...entry, new_data: { ...(entry.new_data ?? {}), ...report } }
              : entry;
          });
          setCurrentReportIds((current) => {
            const next = new Set(reset ? [] : current);
            recordIds.forEach((recordId) => {
              if (reportsById.has(recordId)) next.add(recordId);
              else next.delete(recordId);
            });
            return next;
          });
        }
        const visiblePage = selectedFilter === 'status'
          ? page.filter((entry) => activityStatusChanged(entry) || activityVerificationChanged(entry))
          : page;
        setEntriesByFilter((current) => ({
          ...current,
          [selectedFilter]: reset ? visiblePage : [...current[selectedFilter], ...visiblePage],
        }));
        offsetsRef.current[selectedFilter] = from + page.length;
        setHasMoreByFilter((current) => ({ ...current, [selectedFilter]: page.length === pageSize }));
        loadedFiltersRef.current.add(selectedFilter);
      }
    } catch (loadError) {
      setError(`Aktivnost nije moguće učitati: ${loadError instanceof Error ? loadError.message : 'nepoznata pogreška'}`);
    } finally {
      loadingFiltersRef.current.delete(selectedFilter);
      setLoadingByFilter((current) => ({ ...current, [selectedFilter]: false }));
    }
  }

  async function loadLeaderboard() {
    if (!supabase) {
      setLeaderboardError('Povezivanje sa Supabaseom nije konfigurirano.');
      return;
    }
    setLeaderboardLoading(true);
    setLeaderboardError('');
    try {
      const { data, error: loadError } = await supabase.rpc('get_explorer_leaderboard');
      if (loadError) {
        setLeaderboardError(`Ljestvicu nije moguće učitati: ${loadError.message}`);
      } else {
        setLeaderboard((data ?? []) as ExplorerLeaderboardEntry[]);
        setLeaderboardLoaded(true);
      }
    } catch (loadError) {
      setLeaderboardError(`Ljestvicu nije moguće učitati: ${loadError instanceof Error ? loadError.message : 'nepoznata pogreška'}`);
    } finally {
      setLeaderboardLoading(false);
    }
  }

  useEffect(() => {
    if (filter === 'leaderboard') {
      if (!leaderboardLoaded) void loadLeaderboard();
    } else if (isActivityStreamFilter(filter) && !loadedFiltersRef.current.has(filter)) {
      void loadPage(filter, true);
    }
  }, [filter, leaderboardLoaded]);

  const entries = isActivityStreamFilter(filter) ? entriesByFilter[filter] : [];
  const displayItems = useMemo(() => groupActivity(entries), [entries]);
  const currentUserRank = userId ? leaderboard.findIndex((entry) => entry.user_id === userId) + 1 : 0;

  async function confirmRevert() {
    if (!supabase || !revertTarget || !isHunter) return;
    const selectedFilter: ActivityStreamFilter = revertTarget.table_name === 'comments'
      ? 'reports'
      : revertTarget.action === 'UPDATE' ? 'status' : 'spots';
    const targetWasLoaded = entriesByFilter[selectedFilter].some((entry) => entry.id === revertTarget.id);
    setReverting(true);
    setError('');
    try {
      const { error: revertError } = await supabase.rpc('revert_activity_log', { p_log_id: revertTarget.id });
      if (revertError) {
        setError(`Promjenu nije moguće vratiti: ${revertError.message}`);
        return;
      }
      setEntriesByFilter((current) => ({
        ...current,
        [selectedFilter]: current[selectedFilter].filter((entry) => entry.id !== revertTarget.id),
      }));
      if (targetWasLoaded) {
        offsetsRef.current[selectedFilter] = Math.max(0, offsetsRef.current[selectedFilter] - 1);
      }
      setRevertTarget(null);
      try {
        await onRefreshSpots();
      } catch (refreshError) {
        setError(`Karta se ne može osvježiti: ${refreshError instanceof Error ? refreshError.message : 'nepoznata pogreška'}`);
      }
    } catch (revertError) {
      setError(`Promjenu nije moguće vratiti: ${revertError instanceof Error ? revertError.message : 'nepoznata pogreška'}`);
    } finally {
      setReverting(false);
    }
  }

  function renderSpotLink(entry: ActivityLogEntry) {
    const spotId = activitySpotId(entry);
    const name = activitySpotName(entry, spots);
    if (entry.table_name === 'spots' && entry.action === 'DELETE') return <strong>{name}</strong>;
    return spotId
      ? <button className="activity-spot-link" onClick={() => {
        void onOpenSpot(spotId)
          .then((openError) => { if (openError) setError(openError); })
          .catch((openError: unknown) => setError(`Lokacije nije moguće otvoriti: ${openError instanceof Error ? openError.message : 'nepoznata pogreška'}`));
      }}>{name}</button>
      : <strong>{name}</strong>;
  }

  function renderEntry(entry: ActivityLogEntry) {
    const actor = activityActor(entry);
    const payload = activityPayload(entry);
    const reportForEdit: SpotComment | null = entry.table_name === 'comments'
      && entry.action === 'INSERT'
      && !entry.reverted_at
      && currentReportIds.has(entry.record_id)
      && typeof payload?.user_id === 'string'
      && payload.user_id === userId
      ? {
        id: entry.record_id,
        spot_id: typeof payload.spot_id === 'string' || typeof payload.spot_id === 'number' ? payload.spot_id : '',
        user_id: payload.user_id,
        body: typeof payload.body === 'string' ? payload.body : null,
        is_visit: payload.is_visit === true,
        suggested_status: payload.suggested_status === 'confirmed' || payload.suggested_status === 'promising' || payload.suggested_status === 'nothing'
          ? payload.suggested_status
          : null,
        photo_urls: getPhotoUrls(payload.photo_urls),
        created_at: typeof payload.created_at === 'string' ? payload.created_at : entry.created_at,
      }
      : null;
    const reportText = entry.table_name === 'comments' && typeof payload?.body === 'string' ? payload.body.trim() : '';
    const reportPhotos = entry.table_name === 'comments' ? getPhotoUrls(payload?.photo_urls) : [];
    const oldStatus = entry.old_data?.status;
    const newStatus = entry.new_data?.status;
    let message: ReactNode;
    let icon = '↻';

    if (entry.table_name === 'spots' && entry.action === 'INSERT') {
      icon = '+';
      message = <><strong>{actor}</strong> je dodao novu točku: {renderSpotLink(entry)}</>;
    } else if (entry.table_name === 'spots' && entry.action === 'DELETE') {
      icon = '×';
      message = <><strong>{actor}</strong> je obrisao točku: {renderSpotLink(entry)}</>;
    } else if (entry.table_name === 'spots' && entry.action === 'UPDATE' && (activityStatusChanged(entry) || activityVerificationChanged(entry))) {
      icon = '↔';
      message = <><strong>{actor}</strong> je ažurirao točku {renderSpotLink(entry)}{activityStatusChanged(entry) && <> — status: {activityStatusLabel(oldStatus)} → {activityStatusLabel(newStatus)}</>}{activityVerificationChanged(entry) && <> — verifikacija: {activityValue('is_verified', entry.old_data?.is_verified)} → {activityValue('is_verified', entry.new_data?.is_verified)}</>}</>;
    } else if (entry.table_name === 'spots') {
      icon = '✎';
      message = <><strong>{actor}</strong> je uredio točku: {renderSpotLink(entry)}</>;
    } else if (entry.action === 'INSERT') {
      const suggested = payload?.suggested_status;
      const report = payload?.is_visit
        ? `izvještaj (${typeof suggested === 'string' ? VISIT_STATUS_LABEL[suggested as VisitStatus] ?? suggested : 'nalaz nije naveden'})`
        : 'bilješku';
      message = <><strong>{actor}</strong> je dodao {report} za: {renderSpotLink(entry)}</>;
    } else {
      const verb = entry.action === 'DELETE' ? 'obrisao' : 'uredio';
      message = <><strong>{actor}</strong> je {verb} izvještaj za: {renderSpotLink(entry)}</>;
    }

    const before = entry.old_data ?? {};
    const after = entry.new_data ?? {};
    const changedFields = [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]));

    return (
      <article className="activity-entry" key={entry.id}>
        <span className="activity-icon" aria-hidden="true">{icon}</span>
        <div className="activity-entry-body">
          <p className="activity-message">{message}</p>
          {reportText && <p className="activity-report-text">{reportText.length > 220 ? `${reportText.slice(0, 220).trimEnd()}…` : reportText}</p>}
          {reportPhotos.length > 0 && (
            <div className="activity-report-photos">
              {reportPhotos.slice(0, 3).map((url, index) => (
                <button
                  type="button"
                  key={`${url}-${index}`}
                  aria-label={`Otvori fotografiju ${index + 1} od ${reportPhotos.length}`}
                  onClick={() => onOpenImages(reportPhotos, index)}
                >
                  <img src={url} alt={`Fotografija izvještaja s lokacije ${activitySpotName(entry, spots)}`} loading="lazy" />
                </button>
              ))}
            </div>
          )}
          <time>{activityTime(entry.created_at)}</time>
          <div className="activity-actions">
            {reportForEdit && editingReportId !== entry.id && (
              <button type="button" className="activity-action" onClick={() => setEditingReportId(entry.id)}>Uredi</button>
            )}
            {isHunter && (
              <>
                <button type="button" className="activity-action" onClick={() => setDetailsId(detailsId === entry.id ? null : entry.id)}>
                  {detailsId === entry.id ? 'Sakrij detalje' : 'Detalji'}
                </button>
                {!entry.reverted_at && <button type="button" className="activity-action revert" onClick={() => setRevertTarget(entry)}>Vrati promjenu</button>}
              </>
            )}
          </div>
          {reportForEdit && editingReportId === entry.id && (
            <ReportEditor
              key={entry.id}
              report={reportForEdit}
              userId={reportForEdit.user_id ?? ''}
              onCancel={() => setEditingReportId(null)}
              onSaved={(updated) => {
                setEntriesByFilter((current) => ({
                  ...current,
                  reports: current.reports.map((item) => item.id === entry.id
                    ? { ...item, new_data: { ...(item.new_data ?? {}), ...updated } }
                    : item),
                }));
                setEditingReportId(null);
                void onRefreshSpots();
              }}
            />
          )}
          {isHunter && detailsId === entry.id && (
            <div className="activity-diff">
              {changedFields.length === 0 ? <span>Nema dodatnih detalja.</span> : changedFields.map((field) => (
                <div className="activity-diff-row" key={field}>
                  <strong>{activityFieldLabel(field)}</strong>
                  <span>{activityValue(field, before[field])} → {activityValue(field, after[field])}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </article>
    );
  }

  return (
    <main className="activity-page">
      <div className="activity-content">
        <div className="activity-heading">
          <div><span className="guide-kicker">JAVNI DNEVNIK</span><h1>Aktivnost</h1></div>
          <p>Promjene na lokacijama i terenski izvještaji.</p>
        </div>
        <div className="activity-filters" role="group" aria-label="Prikaz aktivnosti">
          {([
            ['posts', 'Objave'],
            ['spots', 'Nove točke'],
            ['reports', 'Izvještaji'],
            ['status', 'Izmjene statusa'],
            ['leaderboard', 'Ljestvica'],
          ] as const).map(([value, label]) => (
            <button type="button" key={value} className={filter === value ? 'active' : ''} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>
          ))}
        </div>
        {filter === 'posts' ? (
          <CommunityPosts isHunter={isHunter} userId={userId} onRequestLogin={onRequestLogin} />
        ) : filter === 'leaderboard' ? (
          <section className="leaderboard" aria-label="Ljestvica tragača">
            <p className="leaderboard-description">Poredak prema broju različitih provjerenih lokacija na terenu.</p>
            {userId && leaderboardLoaded && (
              <p className="leaderboard-user-rank" aria-live="polite">
                {currentUserRank ? `Tvoj plasman: #${currentUserRank}` : 'Tvoj plasman: još nije zabilježen'}
              </p>
            )}
            {leaderboardError && <p className="activity-error" role="alert">{leaderboardError}</p>}
            {leaderboardLoading ? <p className="muted-message">Učitavanje ljestvice…</p> : leaderboard.length === 0 ? (
              <div className="empty-comments"><span>⌁</span><p>Još nema zabilježenih terenskih izvještaja.</p></div>
            ) : (
              <ol className="leaderboard-list">
                {leaderboard.map((entry, index) => {
                  const position = index + 1;
                  return (
                    <li className={`leaderboard-row${position <= 3 ? ` top-${position}` : ''}${entry.user_id === userId ? ' current-user' : ''}`} key={entry.user_id}>
                      <span className="leaderboard-position" aria-label={`Pozicija ${position}`}>
                        {position <= 3 ? ['🥇', '🥈', '🥉'][index] : position}
                      </span>
                      <strong className="leaderboard-name">{entry.display_name}</strong>
                      <span className="leaderboard-locations">
                        <strong>{entry.unique_locations_count}</strong>
                        <span>{entry.unique_locations_count === 1 ? 'istražena lokacija' : entry.unique_locations_count % 10 >= 2 && entry.unique_locations_count % 10 <= 4 && (entry.unique_locations_count % 100 < 12 || entry.unique_locations_count % 100 > 14) ? 'istražene lokacije' : 'istraženih lokacija'}</span>
                      </span>
                      <span className="leaderboard-badges">
                        <span className="leaderboard-confirmed">◆ {entry.confirmed_found_count} potvrđenih bouldera</span>
                        <span className="leaderboard-reports">{entry.total_reports_count} izvještaja</span>
                      </span>
                    </li>
                  );
                })}
              </ol>
            )}
            {!leaderboardLoading && leaderboardError && (
              <button type="button" className="activity-load-more" onClick={() => void loadLeaderboard()}>Pokušaj ponovno</button>
            )}
          </section>
        ) : isActivityStreamFilter(filter) ? (
        <>
        {error && <p className="activity-error" role="alert">{error}</p>}
        {loadingByFilter[filter] && entries.length === 0 ? <p className="muted-message">Učitavanje aktivnosti…</p> : displayItems.length === 0 ? (
          <div className="empty-comments"><span>↻</span><p>Nema aktivnosti za odabrani filter.</p></div>
        ) : (
          <div className="activity-list">
            {displayItems.map((item) => item.kind === 'entry' ? renderEntry(item.entry) : (
              <article className="activity-batch" key={`batch-${item.entries[0].id}`}>
                <div className="activity-batch-heading">
                  <span className="activity-icon" aria-hidden="true">＋</span>
                  <div><p><strong>{activityActor(item.entries[0])}</strong> je uvezao {item.entries.length} točaka</p><time>{activityTime(item.entries[0].created_at)}</time></div>
                </div>
                <details>
                  <summary>Prikaži uvezene točke</summary>
                  <div className="activity-batch-list">{item.entries.map((entry) => renderEntry(entry))}</div>
                </details>
              </article>
            ))}
          </div>
        )}
        {hasMoreByFilter[filter] && (
          <button type="button" className="activity-load-more" disabled={loadingByFilter[filter]} onClick={() => void loadPage(filter)}>
            {loadingByFilter[filter] ? 'Učitavanje…' : 'Učitaj starije'}
          </button>
        )}
        </>
        ) : null}
      </div>
      {revertTarget && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !reverting) setRevertTarget(null); }}>
          <section className="dialog-card activity-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="activity-revert-title">
            <h2 id="activity-revert-title">Vrati ovu promjenu?</h2>
            <p className="dialog-description">Ova radnja će vratiti prethodno stanje zapisa i trajno ukloniti ovu stavku iz dnevnika aktivnosti.</p>
            <div className="activity-confirm-actions">
              <button type="button" className="button button-secondary" disabled={reverting} onClick={() => setRevertTarget(null)}>Odustani</button>
              <button type="button" className="button button-primary" disabled={reverting} onClick={() => void confirmRevert()}>{reverting ? 'Vraćanje…' : 'Vrati promjenu'}</button>
            </div>
          </section>
        </div>
      )}
    </main>
  );
}

function GuidePage() {
  const fieldSteps = [
    {
      number: '01',
      title: 'Odaberi lokaciju na karti',
      description: <>Klikni na pin za koordinate, opis, status i dosadašnje komentare. Crveni pinovi su neistraženi kandidati.</>,
      icon: '⌖',
    },
    {
      number: '02',
      title: 'Odi na teren',
      description: <>Kopiraj koordinate u omiljenu navigacijsku aplikaciju (preporuka: <a href="https://mapy.com/" target="_blank" rel="noreferrer">Mapy.com</a> zbog planinarskih staza, izohipsi i offline karata).</>,
      icon: '↗',
    },
    {
      number: '03',
      title: 'Ostavi terenski izvještaj',
      description: <>Otvori točku, označi <strong>„Bio/la sam na lokaciji”</strong>, odaberi nalaz (<em>Potvrđen boulder</em>, <em>Obećavajuće</em> ili <em>Nema ništa</em>) i priloži do 3 fotografije. Boja pina se odmah ažurira, a Lovac naknadno verificira status.</>,
      icon: '✎',
    },
    {
      number: '04',
      title: 'Dodaj novu stijenu',
      description: <>Ako u šumi pronađeš boulder koji nije na karti, klikni <strong>„Dodaj točku”</strong> i spremi lokaciju preko trenutnog GPS-a mobitela ili zalijepljenih koordinata.</>,
      icon: '+',
    },
    {
      number: '05',
      title: 'Postani Lovac',
      description: <>Ako želiš samostalno pregledavati LiDAR snimke i masovno uvoziti nove kandidate (<code>.txt</code> i <code>.gpx</code>), u korisničkom izborniku možeš poslati zahtjev za ulogu <strong>Lovca</strong>.</>,
      icon: '★',
    },
  ];

  return (
    <main className="guide-page">
      <div className="guide-content">
        <nav className="guide-jump-nav" aria-label="Brzi prečaci u uputama">
          <a href="#tragaci">Za Tragače <span>5 koraka</span></a>
          <a href="#lovci">Za Lovce <span>LiDAR vodič</span></a>
        </nav>

        <section className="guide-section" id="tragaci" aria-labelledby="guide-trackers-title">
          <div className="guide-section-heading">
            <span className="guide-kicker">DIO 1 · ZA TRAGAČE</span>
            <h2 id="guide-trackers-title">Kako koristiti kartu</h2>
            <p>Svi prijavljeni korisnici po defaultu su <strong>Tragači</strong>. Cilj je istražiti označene lokacije na terenu i javiti ima li tamo stijene za penjanje.</p>
          </div>
          <ol className="guide-field-steps">
            {fieldSteps.map((step) => (
              <li className="guide-card" key={step.number}>
                <span className="guide-card-icon" aria-hidden="true">{step.icon}</span>
                <span className="guide-number">KORAK {step.number}</span>
                <h3>{step.title}</h3>
                <p>{step.description}</p>
              </li>
            ))}
          </ol>
          <p className="safety-note"><span>!</span> Istražuj odgovorno: poštuj privatni posjed, lokalne propise i prirodu.</p>
        </section>

        <section className="guide-section guide-hunter-section" id="lovci" aria-labelledby="guide-hunters-title">
          <div className="guide-section-heading">
            <span className="guide-kicker">DIO 2 · ZA LOVCE</span>
            <h2 id="guide-hunters-title">Lov na stijene pomoću LiDAR-a</h2>
            <p>Ovaj vodič objašnjava kako pomoću javnih LiDAR snimki pronaći potencijalne penjačke stijene pod šumom. Tehnika ima veliku preciznost (pronalazi bouldere visine svega par metara) i omogućuje uklanjanje raslinja kako bi ostao čist oblik reljefa. Svi alati i LiDAR podaci su besplatni (<strong>hvala DGU!</strong>). Ovdje je opisan jedan provjereni način rada u CloudCompareu — ako znaš bolje ili koristiš drugi softver, slobodno radi po svom.</p>
          </div>

          <div className="guide-accordion-list">
            <details className="guide-step">
              <summary><span className="guide-step-number">01</span><span>Odabir DGU listova <code>dof2</code> (mjerilo 1:2000)</span><span className="guide-step-chevron" aria-hidden="true">⌄</span></summary>
              <div className="guide-step-content">
                <p>LiDAR podaci izdaju se po listovima podjele karte u mjerilu <strong>1:2000 (<code>dof2</code>)</strong> — svaki list pokriva 1200 × 800 m. Oznake listova za svoje područje možeš pronaći na tri načina:</p>
                <h4>Izravno na ovoj karti (najbrže)</h4>
                <p>Na karti uključi sloj <strong>„DGU listovi (1:2000)”</strong>, približi željeno područje, klikni na kvadrate koji te zanimaju i preuzmi gotov <code>.txt</code> popis za DGU zahtjev.</p>
                  <p className="guide-availability-note">Sloj možeš uključiti u kontrolama karte. Za pregled većeg područja ili praćenje pregledanih listova možeš koristiti i Mapshaper ili QGIS.</p>

                <h4>Bez instalacije za praćenje pregledanih listova (Mapshaper + Google My Maps)</h4>
                <ol>
                  <li>Preuzmi mrežu listova sa <a href="https://geoportal.dgu.hr/services/atom/podjele_na_listove.zip" target="_blank" rel="noreferrer">stranice DGU-a</a> i raspakiraj <code>dof2.*</code> datoteke.</li>
                  <li>Na <a href="https://mapshaper.org/" target="_blank" rel="noreferrer">mapshaper.org</a> odjednom uvuci svih 5 <code>dof2</code> datoteka (<code>.shp</code>, <code>.dbf</code>, <code>.prj</code>, <code>.shx</code>, <code>.cpg</code>) i klikni <strong>Import</strong>.</li>
                  <li>U <strong>Console</strong> (gore desno) upiši <code>proj wgs84</code>, a zatim izreži svoje područje (jer Google My Maps prima do 2.000 poligona po sloju) naredbom <code>clip bbox=min_lon,min_lat,max_lon,max_lat</code>. Koordinate kuteva očitaš desnim klikom na Google Mapsu — prvo dužina, pa širina.</li>
                  <li>Klikni <strong>Export → KML</strong> i uvezi datoteku na <a href="https://www.google.com/maps/d/" target="_blank" rel="noreferrer">Google My Maps</a>. Klikom na kvadrat vidiš oznaku lista, a stilom ili stupcem <em>Status</em> možeš bojati listove koje si već pregledao.</li>
                </ol>

                <h4>Klasični način na računalu (QGIS)</h4>
                <ol>
                  <li>Instaliraj <a href="https://qgis.org/download/" target="_blank" rel="noreferrer">QGIS</a> (preporuka: <em>Long Term Release</em>).</li>
                  <li>Dodaj DGU topografsku podlogu: <em>Layer → Add Layer → Add WMS/WMTS Layer → New</em>, URL: <code>https://geoportal.dgu.hr/services/tk/wms</code>, klikni <em>Connect</em>, odaberi <strong>TK25</strong> i dodaj sloj.</li>
                  <li>Učitaj mrežu listova: <em>Layer → Add Layer → Add Vector Layer</em> → <code>dof2.shp</code>.</li>
                  <li>U <em>Layer Properties → Labels → Single Labels</em> postavi <code>Value = nomenclatu</code> (u <em>Symbology</em> možeš ostaviti samo obrub kvadrata). Zapiši željene oznake u <code>.txt</code> ili ih izvezi kao <code>.shp</code>.</li>
                </ol>
              </div>
            </details>

            <details className="guide-step">
              <summary><span className="guide-step-number">02</span><span>Slanje zahtjeva DGU-u</span><span className="guide-step-chevron" aria-hidden="true">⌄</span></summary>
              <div className="guide-step-content">
                <ol>
                  <li>Preuzmi obrazac za zahtjev na <a href="https://dgu.gov.hr/proizvodi-i-usluge/podnesite-zahtjev-91/91" target="_blank" rel="noreferrer">stranicama DGU-a</a>.</li>
                  <li>Kod ispunjavanja odaberi:
                    <ul>
                      <li><strong>Vrsta podataka:</strong> Klasificirani izvorni podaci laserskog mjerenja (po listu)</li>
                      <li><strong>Format:</strong> <strong>LAZ</strong> (komprimirani LAS — identični podaci bez gubitka, samo znatno manji za preuzimanje; CloudCompare otvara oba) ili <strong>LAS</strong></li>
                      <li><strong>Prostorni obuhvat / mjerilo:</strong> podjela na listove u mjerilu <strong>1:2000 (<code>dof2</code>)</strong></li>
                    </ul>
                    Tablicu u obrascu ne treba popunjavati ako prilažeš <code>.txt</code> popis listova (ili <code>.shp</code>).
                  </li>
                  <li>Ispunjeni PDF obrazac i <code>.txt</code> popis listova (ili <code>.shp</code>) pošalji na <a href="mailto:izdavanje.podataka@dgu.hr"><code>izdavanje.podataka@dgu.hr</code></a>.</li>
                </ol>
              </div>
            </details>

            <details className="guide-step">
              <summary><span className="guide-step-number">03</span><span>Priprema snimke u CloudCompareu</span><span className="guide-step-chevron" aria-hidden="true">⌄</span></summary>
              <div className="guide-step-content">
                <p>Preuzmi besplatni <a href="https://www.cloudcompare.org/release/" target="_blank" rel="noreferrer">CloudCompare</a>.</p>
                <h4>Učitavanje</h4>
                <p>Otvori <code>.laz</code> ili <code>.las</code> datoteku. Kad program ponudi <strong>Global Shift</strong>, <strong>obavezno ga prihvati</strong> — time se čuvaju točne geografske koordinate za izvoz, a 3D prikaz radi glatko.</p>
                <h4>Uklanjanje raslinja (dva načina)</h4>
                <ul>
                  <li><strong>Brzi način (DGU klasifikacija):</strong> Označi oblak u <em>DB Tree</em>, u <em>Properties → Scalar Fields</em> postavi <code>Active = Classification</code>, zatim <em>Edit → Scalar fields → Filter by Value</em> od <strong>1 do 3</strong>. <em>Napomena: automatska klasifikacija ponekad strme bouldere svrstava u vegetaciju pa dio stijena može nestati.</em></li>
                  <li><strong>Precizniji način — Zadnji odjeci (Last Returns):</strong> Zadržava sve zrake koje su prošle kroz krošnju do tla ili stijene:
                    <ol>
                      <li><em>Edit → Scalar fields → Arithmetic</em> → <code>SF 1 = Number Of Returns</code>, <code>Operation = minus (-)</code>, <code>SF 2 = Return Number</code> (ostavi <em>Update SF 1 directly</em> <strong>isključeno</strong>) → <strong>OK</strong>. Zadnji odjeci sada imaju vrijednost <strong>0</strong>.</li>
                      <li><em>Edit → Scalar fields → Filter by Value</em> → <code>Min = 0</code>, <code>Max = 0</code> → <strong>Export</strong>.</li>
                      <li>Sakrij izvorni oblak u <em>DB Tree</em>. Na novom oblaku uključi preglednije bojanje (<em>Edit → Colors → Height Ramp</em> po osi Z ili <em>Scalar Fields → Intensity</em>) i obavezno uključi sjenčanje <em>Display → Shaders &amp; filters → E.D.L.</em> kako bi rubovi stijena odmah iskočili.</li>
                    </ol>
                  </li>
                </ul>

                <h4>Podjela lista na manje komade (za sistematski pregled)</h4>
                <ul>
                  <li>Budući da je jedan list velik (1200 × 800 m) i lako je propustiti dio šume ili se izgubiti, podijeli očišćeni oblak u mrežu manjih kvadrata.</li>
                  <li>Označi oblak i otvori <strong>Tools → Segmentation → Cross Section</strong>.</li>
                  <li>Podesi širinu i duljinu okvira (npr. <code>200 × 200 m</code> ili <code>300 × 200 m</code>).</li>
                  <li>Klikni <strong>Export multiple slices</strong> (ikona višestrukog rezanja), označi samo osi <strong>X</strong> i <strong>Y</strong> (Z ostavi isključen) i potvrdi.</li>
                  <li>U <em>DB Tree</em> dobit ćeš mapu s pojedinačnim kvadratima koje možeš paliti i pregledavati redom jedan po jedan.</li>
                </ul>
                <h4>Naprednije metode</h4>
                <p>Opisani postupak dovoljan je za pouzdano ručno traženje. Tko želi ići dalje, može eksperimentirati i s naprednijim tehnikama poput pretvaranja oblaka u 3D mesh, naprednog filtriranja reljefa u CloudCompareu, izrade karata nagiba (<em>Slope</em>) u QGIS-u ili poluautomatske detekcije kandidata.</p>
              </div>
            </details>

            <details className="guide-step">
              <summary><span className="guide-step-number">04</span><span>Označavanje i izvoz točaka s imenima</span><span className="guide-step-chevron" aria-hidden="true">⌄</span></summary>
              <div className="guide-step-content">
                <ol>
                  <li>Pokreni alat <strong>Point list picking</strong> i klikom označavaj zanimljive stijene.</li>
                  <li><strong>Mjerenje visine bouldera:</strong> U <em>Point list picking</em> označi jednu točku na vrhu bouldera i jednu pri dnu. U popisu očitaj njihove Z koordinate; visina bouldera u metrima je razlika između njih (<code>|Z vrh − Z dno|</code>).</li>
                  <li><strong>Dodavanje vlastitih imena (i bilješki) prije izvoza:</strong>
                    <ul>
                      <li>U samom prozoru <em>Point list picking</em> ne možeš tipkati nazive, ali možeš u <em>DB Tree</em> (lijevo): raširi popis označenih točaka, klikni na pojedinu oznaku (<code>Point #0</code>, <code>Point #1</code>...) i pritisni <kbd>F2</kbd> za preimenovanje.</li>
                      <li>Klik na oznaku u stablu ističe tu točku u 3D prikazu pa uvijek znaš koju stijenu imenuješ.</li>
                      <li><strong>Savjet:</strong> Na početak naziva stavi ocjenu i kratki opis u formatu <code>ocjena; kratki opis</code> (npr. <code>4; 4m prevjes</code>, <code>2; visoka ploča</code>). Pri uvozu se to automatski pretvara u LiDAR ocjenu i naziv točke.</li>
                      <li><strong>Nastavak drugi dan:</strong> Ako ne stigneš pregledati cijeli list odjednom, spremi projekt u CloudCompareov <code>.bin</code> format (čuva oznake i njihova imena, dok ih <code>.laz</code> ne pamti).</li>
                    </ul>
                  </li>
                  <li>Kad završiš, u prozoru <em>Point list picking</em> obavezno označi <strong>Show global coordinates</strong> i izvezi točke kao <code>Name, X, Y, Z</code> u <code>.txt</code> datoteku.</li>
                </ol>
              </div>
            </details>

            <details className="guide-step">
              <summary><span className="guide-step-number">05</span><span>Uvoz točaka na kartu</span><span className="guide-step-chevron" aria-hidden="true">⌄</span></summary>
              <div className="guide-step-content">
                <ol>
                  <li><strong>Izravno na ovu stranicu (preporučeno za Lovce):</strong> Otvori <strong>Lovci → Uvoz</strong>, odaberi svoj <code>.txt</code> iz CloudComparea (ili <code>.gpx</code>) i potvrdi. Aplikacija automatski pretvara HTRS96/TM koordinate u GPS, provjerava duplikate i preuzima tvoja imena točaka.</li>
                  <li><strong>Opcionalno — za vlastitu kartu u Mapy.com preko QGIS-a:</strong> Ako točke želiš imati i u osobnoj mapi na mobitelu, učitaj <code>.txt</code> u QGIS (<em>Add Delimited Text Layer</em>, <code>X, Y, Z</code> u projekciji <code>EPSG:3765</code>), izvezi sloj kao <code>.gpx</code> (u <code>WGS84</code>) i uvezi ga u mapu u aplikaciji Mapy.com.</li>
                </ol>
              </div>
            </details>
          </div>
        </section>

        <p className="guide-farewell">Sretna potraga!</p>
      </div>
    </main>
  );
}

function NavigationIcon({ name }: { name: 'map' | 'guide' | 'activity' | 'hunters' }) {
  return (
    <svg className="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {name === 'map' && (
        <>
          <path d="m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3z" />
          <path d="M9 3v15m6-12v15" />
        </>
      )}
      {name === 'guide' && (
        <>
          <path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3V4z" />
          <path d="M5 17a3 3 0 0 1 3-3h11M9 8h6m-6 3h6" />
        </>
      )}
      {name === 'activity' && (
        <>
          <path d="M3 12h4l2.2-6 4.1 12 2.2-6H21" />
          <circle cx="12" cy="12" r="9" />
        </>
      )}
      {name === 'hunters' && (
        <>
          <circle cx="12" cy="12" r="8" />
          <circle cx="12" cy="12" r="3" />
          <path d="M12 2v3m0 14v3M2 12h3m14 0h3" />
        </>
      )}
    </svg>
  );
}

export default function App() {
  const [tab, setTab] = useState<Tab>('map');
  const [spots, setSpots] = useState<Spot[]>([]);
  const [reviewersBySpot, setReviewersBySpot] = useState<Record<string, string[]>>({});
  const [reviewersError, setReviewersError] = useState('');
  const [selectedSpot, setSelectedSpot] = useState<Spot | null>(null);
  const [mapFocusSpot, setMapFocusSpot] = useState<Spot | null>(null);
  const [locationTracking, setLocationTracking] = useState(false);
  const [locationCenterRequest, setLocationCenterRequest] = useState(0);
  const [userLocation, setUserLocation] = useState<UserLocation | null>(null);
  const [locationError, setLocationError] = useState('');
  const [enabledStatuses, setEnabledStatuses] = useState<Set<SpotStatus>>(() => new Set(Object.keys(STATUS_META) as SpotStatus[]));
  const [selectedAuthors, setSelectedAuthors] = useState<Set<string>>(() => new Set());
  const [selectedLidarRatings, setSelectedLidarRatings] = useState<Set<string>>(() => new Set());
  const [baseMap, setBaseMap] = useState<BaseMap>('topo');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [sessionUser, setSessionUser] = useState<{ id: string; email?: string } | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [profileError, setProfileError] = useState('');
  const [editingName, setEditingName] = useState(false);
  const [displayNameInput, setDisplayNameInput] = useState('');
  const [profileBusy, setProfileBusy] = useState(false);
  const [showAuth, setShowAuth] = useState(false);
  const [passwordRecovery, setPasswordRecovery] = useState(false);
  const [showAdmin, setShowAdmin] = useState(false);
  const [addingSpot, setAddingSpot] = useState(false);
  const [showAdminRequest, setShowAdminRequest] = useState(false);
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [dof2Enabled, setDof2Enabled] = useState(false);
  const [selectedDguNames, setSelectedDguNames] = useState<string[]>([]);
  const [dguNotice, setDguNotice] = useState('');
  const [dguCopyStatus, setDguCopyStatus] = useState('');

  const handleLocationPosition = useCallback((location: UserLocation) => {
    setUserLocation(location);
  }, []);
  const handleLocationError = useCallback((message: string) => {
    setLocationError(message);
  }, []);
  const handleLocationStop = useCallback(() => {
    setLocationTracking(false);
  }, []);

  function openLightbox(urls: string[], index = 0) {
    if (urls.length > 0) setLightbox({ urls, index });
  }

  const refreshReviewers = useCallback(async () => {
    if (!supabase) return;
    try {
      setReviewersBySpot(await loadVisitReviewers());
      setReviewersError('');
    } catch (error) {
      setReviewersError(error instanceof Error ? error.message : 'Terenske izvještaje nije moguće učitati.');
    }
  }, []);

  const refreshSpots = useCallback(async () => {
    if (!supabase) return;
    const { data, error } = await supabase.from('spots_with_stats').select('*').eq('approved', true);
    if (error) {
      setLoadError(`Lokacije se ne mogu učitati: ${error.message}`);
      return;
    }
    setSpots((data ?? []) as Spot[]);
    setLoadError('');
    setSelectedSpot((current) => current ? ((data ?? []).find((spot) => spot.id === current.id) as Spot | undefined) ?? null : null);
    await refreshReviewers();
  }, [refreshReviewers]);

  const loadProfile = useCallback(async (userId: string) => {
    if (!supabase) return;
    const { data, error } = await supabase
      .from('profiles')
      .select('id, display_name, is_admin')
      .eq('id', userId)
      .maybeSingle();
    if (error) {
      setProfileError(`Profil se ne može učitati: ${error.message}`);
      setProfile(null);
      return;
    }
    setProfileError('');
    const nextProfile = (data as Profile | null) ?? { id: userId, display_name: null, is_admin: false };
    setProfile(nextProfile);
    setDisplayNameInput(nextProfile.display_name ?? '');
  }, []);

  useEffect(() => {
    if (!supabase) {
      setLoadError('Dodajte VITE_SUPABASE_URL i VITE_SUPABASE_ANON_KEY u .env.local kako biste učitali lokacije.');
      setLoading(false);
      setAuthLoading(false);
      return;
    }
    let active = true;
    void supabase.auth.getSession().then(({ data, error }) => {
      if (error) setProfileError(`Sesiju nije moguće provjeriti: ${error.message}`);
      if (!active) return;
      const user = data.session?.user;
      setSessionUser(user ? { id: user.id, email: user.email } : null);
      if (user) void loadProfile(user.id);
      setAuthLoading(false);
    });
    const { data: authListener } = supabase.auth.onAuthStateChange((event, session) => {
      const user = session?.user;
      setSessionUser(user ? { id: user.id, email: user.email } : null);
      if (event === 'PASSWORD_RECOVERY' && user) {
        setPasswordRecovery(true);
        setShowAuth(true);
        window.setTimeout(() => { void loadProfile(user.id); }, 0);
      }
      if (!user) {
        setProfile(null);
        setEditingName(false);
        setPasswordRecovery(false);
      }
    });
    return () => {
      active = false;
      authListener.subscription.unsubscribe();
    };
  }, [loadProfile]);

  useEffect(() => {
    let active = true;
    void refreshReviewers();
    async function initialLoad() {
      if (!supabase) return;
      const { data, error } = await supabase.from('spots_with_stats').select('*').eq('approved', true);
      if (!active) return;
      if (error) setLoadError(`Lokacije se ne mogu učitati: ${error.message}`);
      else setSpots((data ?? []) as Spot[]);
      setLoading(false);
    }
    void initialLoad();
    return () => { active = false; };
  }, [refreshReviewers]);

  const authors = useMemo(
    () => [...new Set(spots.map((spot) => spot.author_name).filter((name): name is string => Boolean(name)))].sort((a, b) => a.localeCompare(b, 'hr')),
    [spots],
  );
  const visibleSpots = useMemo(() => spots.filter((spot) => {
    if (!enabledStatuses.has(spot.status)) return false;
    const authorMatches = selectedAuthors.size === 0
      || (selectedAuthors.has('__admins__') && spot.author_is_admin === true)
      || (spot.author_name !== null && selectedAuthors.has(spot.author_name));
    if (!authorMatches) return false;
    const ratingMatches = selectedLidarRatings.size === 0
      || (selectedLidarRatings.has('unrated') && spot.lidar_rating === null)
      || selectedLidarRatings.has(String(spot.lidar_rating));
    if (!ratingMatches) return false;
    return true;
  }), [spots, enabledStatuses, selectedAuthors, selectedLidarRatings]);

  function toggleStatus(status: SpotStatus) {
    setEnabledStatuses((current) => {
      const next = new Set(current);
      if (next.has(status)) next.delete(status);
      else next.add(status);
      return next;
    });
  }

  function toggleAuthorFilter(author: string) {
    setSelectedAuthors((current) => {
      const next = new Set(current);
      if (next.has(author)) next.delete(author);
      else next.add(author);
      return next;
    });
  }

  function toggleLidarRatingFilter(rating: string) {
    setSelectedLidarRatings((current) => {
      const next = new Set(current);
      if (next.has(rating)) next.delete(rating);
      else next.add(rating);
      return next;
    });
  }

  function toggleDguSheet(name: string) {
    setSelectedDguNames((current) => current.includes(name)
      ? current.filter((selectedName) => selectedName !== name)
      : [...current, name]);
    setDguCopyStatus('');
  }

  function downloadDguList() {
    if (selectedDguNames.length === 0) return;
    const url = URL.createObjectURL(new Blob([`${selectedDguNames.join('\n')}\n`], { type: 'text/plain;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'dgu_listovi.txt';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function copyDguList() {
    try {
      await navigator.clipboard.writeText(selectedDguNames.join('\n'));
      setDguCopyStatus('Oznake su kopirane.');
    } catch {
      setDguCopyStatus('Popis nije moguće kopirati iz ovog preglednika.');
    }
  }

  async function saveDisplayName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase || !sessionUser || !displayNameInput.trim()) return;
    setProfileBusy(true);
    const { data: updatedProfile, error } = await supabase
      .from('profiles')
      .update({ display_name: displayNameInput.trim() })
      .eq('id', sessionUser.id)
      .select('id')
      .maybeSingle();
    if (error) setProfileError(`Nadimak nije moguće spremiti: ${error.message}`);
    else if (!updatedProfile) setProfileError('Profilni redak ne postoji u tablici profiles. U Supabaseu treba omogućiti automatsko stvaranje profila za novog korisnika.');
    else {
      setProfile((current) => current ? { ...current, display_name: displayNameInput.trim() } : current);
      setEditingName(false);
      setProfileError('');
    }
    setProfileBusy(false);
  }

  async function signOut() {
    if (!supabase) return;
    const { error } = await supabase.auth.signOut();
    if (error) setProfileError(`Odjava nije uspjela: ${error.message}`);
  }

  function selectAdminSpot(spot: Spot) {
    setShowAdmin(false);
    setTab('map');
    setSelectedSpot(spot);
  }

  async function openActivitySpot(spotId: string): Promise<string | null> {
    let spot = spots.find((item) => String(item.id) === spotId);
    if (!spot && !supabase) return 'Povezivanje sa Supabaseom nije konfigurirano.';
    if (!spot && supabase) {
      const { data, error } = await supabase.from('spots_with_stats').select('*').eq('id', spotId).eq('approved', true).maybeSingle();
      if (error) return `Lokaciju nije moguće učitati: ${error.message}`;
      const fetchedSpot = (data as Spot | null) ?? undefined;
      spot = fetchedSpot;
      if (fetchedSpot) {
        setSpots((current) => current.some((item) => String(item.id) === spotId) ? current : [...current, fetchedSpot]);
      }
    }
    if (!spot) return 'Ova lokacija više nije dostupna ili je obrisana.';
    setEnabledStatuses(new Set(Object.keys(STATUS_META) as SpotStatus[]));
    setSelectedAuthors(new Set());
    setSelectedLidarRatings(new Set());
    setSelectedSpot(spot);
    setMapFocusSpot(spot);
    setTab('map');
    return null;
  }

  const clearMapFocus = useCallback(() => setMapFocusSpot(null), []);

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#" onClick={(event) => { event.preventDefault(); setTab('map'); }}>
          <span className="brand-mark" aria-hidden="true"><img src="/favicon.png" alt="" /></span>
          <span className="brand-name">MEDVEDNICA<span> / BOULDER HUNT</span></span>
        </a>
        <nav className="main-nav" aria-label="Glavna navigacija">
          <button aria-label="Karta" className={tab === 'map' ? 'nav-tab active' : 'nav-tab'} onClick={() => setTab('map')}><NavigationIcon name="map" /><span className="nav-label">Karta</span></button>
          <button aria-label="Upute" className={tab === 'guide' ? 'nav-tab active' : 'nav-tab'} onClick={() => setTab('guide')}><NavigationIcon name="guide" /><span className="nav-label">Upute</span></button>
          <button aria-label="Aktivnost" className={tab === 'activity' ? 'nav-tab active' : 'nav-tab'} onClick={() => setTab('activity')}><NavigationIcon name="activity" /><span className="nav-label">Aktivnost</span></button>
          {profile?.is_admin && <button aria-label="Lovci" className="nav-tab" onClick={() => setShowAdmin(true)}><NavigationIcon name="hunters" /><span className="nav-label">Lovci</span></button>}
        </nav>
        <div className="account-area">
          {authLoading ? <span className="topbar-note">Učitavanje…</span> : sessionUser ? (
            <>
              {editingName ? (
                <form className="nickname-form" onSubmit={(event) => void saveDisplayName(event)}>
                  <input aria-label="Novi nadimak" value={displayNameInput} onChange={(event) => setDisplayNameInput(event.target.value)} placeholder="Nadimak" maxLength={60} required />
                  <button type="submit" disabled={profileBusy}>Spremi</button>
                  <button type="button" onClick={() => { setEditingName(false); setDisplayNameInput(profile?.display_name ?? ''); }}>×</button>
                </form>
              ) : (
                <button className="account-name" onClick={() => setEditingName(true)} title="Uredi nadimak">{profile?.display_name || sessionUser.email || 'Tragač'} <span>✎</span></button>
              )}
              <span className={`account-role ${profile?.is_admin ? 'hunter' : ''}`}>{profile?.is_admin ? 'Lovac' : 'Tragač'}</span>
              {profile?.is_admin !== true && <button className="account-button" onClick={() => setShowAdminRequest(true)}>Zatraži status Lovca</button>}
              <button className="account-button" onClick={() => void signOut()}>Odjava</button>
            </>
          ) : (
            <button className="account-button sign-in-button" onClick={() => setShowAuth(true)}>Prijava</button>
          )}
        </div>
      </header>

      {tab === 'map' ? (
        <main className="map-view">
          <MapContainer center={[45.895, 15.948]} zoom={13} zoomControl={false} className="leaflet-map" scrollWheelZoom preferCanvas={true}>
            <TileLayer key={baseMap} url={TILE_LAYERS[baseMap].url} attribution={TILE_LAYERS[baseMap].attribution} maxZoom={19} />
            <MapResizer panelOpen={selectedSpot !== null} />
            <MapFocusController spot={mapFocusSpot} onFocused={clearMapFocus} />
            <UserLocationTracker
              active={locationTracking}
              centerRequest={locationCenterRequest}
              onPosition={handleLocationPosition}
              onError={handleLocationError}
              onStop={handleLocationStop}
            />
            <DguSheetLayer
              enabled={dof2Enabled}
              selectedNames={selectedDguNames}
              onToggleSelection={toggleDguSheet}
              onNotice={setDguNotice}
              onCopyStatus={setDguCopyStatus}
            />
            {visibleSpots.map((spot) => {
              const status = STATUS_META[spot.status] ?? STATUS_META.unexplored;
              const verification = verificationLabel(spot);
              const reviewer = reviewerLabel(spot, reviewersBySpot[String(spot.id)]);
              const provisional = spot.status !== 'unexplored' && !spot.is_verified;
              return (
                <CircleMarker
                  key={spot.id}
                  center={[spot.lat, spot.lon]}
                  radius={selectedSpot?.id === spot.id ? 10 : 7}
                  pathOptions={{
                    color: spot.is_verified ? '#ffffff' : provisional ? '#fffdf8' : '#f8f6ed',
                    weight: spot.is_verified ? 3 : 2,
                    dashArray: provisional ? '3 4' : undefined,
                    fillColor: status.color,
                    fillOpacity: provisional ? 0.55 : 0.95,
                  }}
                  eventHandlers={{ click: () => { if (!addingSpot) setSelectedSpot(spot); } }}
                >
                  <Tooltip direction="top" offset={[0, -7]}>
                    <span className="map-tooltip-status" style={{ color: status.color }}>{status.label}</span>
                    {verification && <span className={`map-tooltip-verification ${spot.is_verified ? 'verified' : 'unverified'}`}>{verification}</span>}
                    <span>{spot.name}</span>
                    <span className="map-tooltip-attribution">{addedByLabel(spot)}</span>
                    {reviewer && <span className="map-tooltip-attribution">{reviewer}</span>}
                    <span className="map-tooltip-rating">
                      LiDAR: {spot.lidar_rating !== null ? `${spot.lidar_rating} / 5` : 'Nije ocijenjeno'}
                    </span>
                    <span className="map-tooltip-count">{spot.visit_count} posjeta · {spot.photo_count} slika · {spot.comment_count} komentara</span>
                  </Tooltip>
                </CircleMarker>
              );
            })}
          </MapContainer>
          <button
            type="button"
            className={`map-location-button${locationTracking ? ' active' : ''}`}
            aria-label={locationTracking ? 'Moja lokacija — ponovno centriraj kartu' : 'Moja lokacija'}
            aria-pressed={locationTracking}
            title={locationTracking
              ? userLocation
                ? `Ponovno centriraj na moju lokaciju (točnost ±${Math.round(userLocation.accuracy)} m)`
                : 'Traženje GPS signala…'
              : 'Prikaži moju lokaciju'}
            onClick={() => {
              setLocationError('');
              if (locationTracking) {
                setLocationCenterRequest((request) => request + 1);
              } else {
                setLocationTracking(true);
              }
            }}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="6.5" />
              <circle cx="12" cy="12" r="2" />
              <path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
            </svg>
          </button>
          {locationError && (
            <div className="location-error-toast" role="alert">
              <span>{locationError}</span>
              <button type="button" onClick={() => setLocationError('')} aria-label="Zatvori obavijest">×</button>
            </div>
          )}
          {dguNotice && <div className={`dgu-map-notice ${dguNotice.startsWith('DGU listove nije moguće') ? 'error' : ''}`} role="status">{dguNotice}</div>}
          <div className="map-controls">
            <div className="base-switcher" aria-label="Odabir podloge karte">
              {(Object.keys(TILE_LAYERS) as BaseMap[]).map((layer) => <button key={layer} className={baseMap === layer ? 'base-option active' : 'base-option'} onClick={() => setBaseMap(layer)} aria-pressed={baseMap === layer}>{TILE_LAYERS[layer].name}</button>)}
            </div>
            <details className="filter-card">
              <summary className="filter-heading">
                <span className="filter-title">Filtri</span>
                <span className="filter-summary-meta">
                  <span className="filter-count">{visibleSpots.length}</span>
                  <span className="filter-chevron" aria-hidden="true">⌄</span>
                </span>
              </summary>
              <div className="filter-body">
                <div className="filter-options">
                  {(Object.keys(STATUS_META) as SpotStatus[]).map((status) => (
                    <label className="filter-option" key={status}>
                      <input type="checkbox" checked={enabledStatuses.has(status)} onChange={() => toggleStatus(status)} />
                      <span className="filter-indicator" style={{ '--status-color': STATUS_META[status].color } as CSSProperties} />
                      <span>{STATUS_META[status].label}</span>
                    </label>
                  ))}
                </div>
                <label className="dgu-layer-toggle">
                  <input type="checkbox" checked={dof2Enabled} onChange={(event) => {
                    setDof2Enabled(event.target.checked);
                    setDguCopyStatus('');
                  }} />
                  <span>DGU listovi (1:2000)</span>
                </label>
                <details className="multi-filter">
                  <summary>Autori točaka <span>{selectedAuthors.size ? `${selectedAuthors.size} od ${authors.length + 1}` : 'Svi'}</span></summary>
                  <div className="multi-filter-options">
                    <label className="filter-option">
                      <input type="checkbox" checked={selectedAuthors.has('__admins__')} onChange={() => toggleAuthorFilter('__admins__')} />
                      <span className="filter-indicator" style={{ '--status-color': '#547a5d' } as CSSProperties} />
                      <span>Samo Lovci</span>
                    </label>
                    {authors.map((author) => (
                      <label className="filter-option" key={author}>
                        <input type="checkbox" checked={selectedAuthors.has(author)} onChange={() => toggleAuthorFilter(author)} />
                        <span className="filter-indicator" style={{ '--status-color': '#547a5d' } as CSSProperties} />
                        <span>{author}</span>
                      </label>
                    ))}
                  </div>
                  {selectedAuthors.size > 0 && <button type="button" className="multi-filter-clear" onClick={() => setSelectedAuthors(new Set())}>Prikaži sve</button>}
                </details>
                <details className="multi-filter">
                  <summary>LiDAR ocjena <span>{selectedLidarRatings.size ? `${selectedLidarRatings.size} od 6` : 'Sve'}</span></summary>
                  <div className="multi-filter-options">
                    <label className="filter-option">
                      <input type="checkbox" checked={selectedLidarRatings.has('unrated')} onChange={() => toggleLidarRatingFilter('unrated')} />
                      <span className="filter-indicator" style={{ '--status-color': '#547a5d' } as CSSProperties} />
                      <span>Nije ocijenjeno</span>
                    </label>
                    {[1, 2, 3, 4, 5].map((rating) => (
                      <label className="filter-option" key={rating}>
                        <input type="checkbox" checked={selectedLidarRatings.has(String(rating))} onChange={() => toggleLidarRatingFilter(String(rating))} />
                        <span className="filter-indicator" style={{ '--status-color': '#547a5d' } as CSSProperties} />
                        <span>{rating} / 5</span>
                      </label>
                    ))}
                  </div>
                  {selectedLidarRatings.size > 0 && <button type="button" className="multi-filter-clear" onClick={() => setSelectedLidarRatings(new Set())}>Sve ocjene</button>}
                </details>
              </div>
            </details>
            {sessionUser && <button className="add-spot-button" onClick={() => { setAddingSpot(true); setSelectedSpot(null); }}>+ Dodaj točku</button>}
          </div>
          {selectedDguNames.length > 0 && (
            <div className="dgu-selection-bar" role="region" aria-label="Odabrani DGU listovi">
              <strong>{selectedDguNames.length} {selectedDguNames.length === 1 ? 'list' : 'listova'} za DGU</strong>
              <button type="button" onClick={downloadDguList}>Preuzmi .txt</button>
              <button type="button" onClick={() => void copyDguList()}>Kopiraj sve</button>
              <button type="button" className="dgu-clear-button" onClick={() => {
                setSelectedDguNames([]);
                setDguCopyStatus('');
              }}>Očisti</button>
              {dguCopyStatus && <span role="status">{dguCopyStatus}</span>}
            </div>
          )}
          {(loading || loadError || reviewersError) && <div className={loadError || reviewersError ? 'map-message map-error' : 'map-message'}>{loading ? <><span className="spinner" /> Učitavanje lokacija…</> : <><span>!</span> {loadError || reviewersError}</>}</div>}
          {profileError && <div className="profile-error-toast">{profileError}<button onClick={() => setProfileError('')} aria-label="Zatvori">×</button></div>}
          <div className="map-credit">PODACI O LOKACIJAMA · MEDVEDNICA</div>
          {selectedSpot && <SpotDetails spot={selectedSpot} profile={profile} reviewersBySpot={reviewersBySpot} onClose={() => setSelectedSpot(null)} onRefresh={refreshSpots} onSpotUpdated={(updated) => setSelectedSpot(updated)} onImageOpen={(url) => openLightbox([url])} />}
        </main>
      ) : tab === 'guide' ? <GuidePage /> : (
        <ActivityPage
          isHunter={profile?.is_admin === true}
          userId={sessionUser?.id ?? null}
          onRequestLogin={() => setShowAuth(true)}
          spots={spots}
          onOpenSpot={openActivitySpot}
          onOpenImages={openLightbox}
          onRefreshSpots={refreshSpots}
        />
      )}

      {showAuth && <AuthModal
        initialMode={passwordRecovery ? 'recovery' : 'login'}
        onClose={() => { setShowAuth(false); setPasswordRecovery(false); }}
        onAuthenticated={async (userId, signupError) => {
          setShowAuth(false);
          setPasswordRecovery(false);
          await loadProfile(userId);
          if (signupError) setProfileError(signupError);
        }}
      />}
      {addingSpot && sessionUser && <AddSpotModal
        userId={sessionUser.id}
        spots={spots}
        isAdmin={profile?.is_admin === true}
        onClose={() => setAddingSpot(false)}
        onRequestAdmin={() => { setAddingSpot(false); setShowAdminRequest(true); }}
        onSaved={refreshSpots}
      />}
      {showAdminRequest && sessionUser && <AdminRequestModal userId={sessionUser.id} onClose={() => setShowAdminRequest(false)} />}
      {showAdmin && profile?.is_admin && sessionUser && <AdminModal onClose={() => setShowAdmin(false)} onSelectSpot={selectAdminSpot} onRefresh={refreshSpots} createdBy={sessionUser.id} spots={spots} reviewersBySpot={reviewersBySpot} />}
      {lightbox && (
        <div className="lightbox-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setLightbox(null); }}>
          <button type="button" className="lightbox-close" onClick={() => setLightbox(null)} aria-label="Zatvori sliku">×</button>
          {lightbox.urls.length > 1 && (
            <>
              <button
                type="button"
                className="lightbox-navigation previous"
                aria-label="Prethodna slika"
                onClick={() => setLightbox((current) => current && ({
                  ...current,
                  index: (current.index - 1 + current.urls.length) % current.urls.length,
                }))}
              >‹</button>
              <button
                type="button"
                className="lightbox-navigation next"
                aria-label="Sljedeća slika"
                onClick={() => setLightbox((current) => current && ({
                  ...current,
                  index: (current.index + 1) % current.urls.length,
                }))}
              >›</button>
              <span className="lightbox-counter" aria-live="polite">{lightbox.index + 1} / {lightbox.urls.length}</span>
            </>
          )}
          <img src={lightbox.urls[lightbox.index]} alt="Uvećana fotografija lokacije" />
        </div>
      )}
    </div>
  );
}
