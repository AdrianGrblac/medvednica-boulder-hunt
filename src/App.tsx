import { useEffect, useMemo, useState } from 'react';
import { CircleMarker, MapContainer, TileLayer, useMap } from 'react-leaflet';
import type { Spot, SpotComment, SpotStatus } from './types';
import { supabase } from './lib/supabase';

type Tab = 'map' | 'guide';
type BaseMap = 'topo' | 'street' | 'satellite';

const STATUS_META: Record<SpotStatus, { label: string; color: string }> = {
  unexplored: { label: 'Neistraženo', color: '#e65f4f' },
  promising: { label: 'Obećavajuće', color: '#e89a43' },
  confirmed: { label: 'Potvrđeno', color: '#4d9d70' },
  nothing: { label: 'Nema ništa', color: '#929994' },
  restricted: { label: 'Privatno / zabranjeno', color: '#303632' },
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

function MapResizer({ panelOpen }: { panelOpen: boolean }) {
  const map = useMap();
  useEffect(() => {
    const timer = window.setTimeout(() => map.invalidateSize(), 280);
    return () => window.clearTimeout(timer);
  }, [map, panelOpen]);
  return null;
}

function formatCoordinates(value: number) {
  return value.toFixed(5);
}

function getPhotoUrls(value: SpotComment['photo_urls']): string[] {
  if (Array.isArray(value)) return value.filter((url) => typeof url === 'string');
  if (typeof value !== 'string' || value.trim() === '') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.filter((url): url is string => typeof url === 'string');
  } catch {
    return [value];
  }
  return [];
}

function profileName(profile: SpotComment['profiles']) {
  if (Array.isArray(profile)) return profile[0]?.display_name;
  return profile?.display_name;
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
<gpx version="1.1" creator="Medvednica Boulder Atlas" xmlns="http://www.topografix.com/GPX/1/1">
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

function SpotDetails({
  spot,
  onClose,
}: {
  spot: Spot;
  onClose: () => void;
}) {
  const [comments, setComments] = useState<SpotComment[]>([]);
  const [commentsLoading, setCommentsLoading] = useState(true);
  const [commentsError, setCommentsError] = useState('');

  useEffect(() => {
    let active = true;
    async function loadComments() {
      setComments([]);
      setCommentsError('');
      setCommentsLoading(true);
      if (!supabase) {
        setCommentsError('Povezivanje sa Supabaseom nije konfigurirano.');
        setCommentsLoading(false);
        return;
      }
      const { data, error } = await supabase
        .from('comments')
        .select('*, profiles(display_name)')
        .eq('spot_id', spot.id);
      if (!active) return;
      if (error) {
        setCommentsError(`Komentari se ne mogu učitati: ${error.message}`);
      } else {
        const sorted = (data ?? []).slice().sort((a, b) => {
          const dateA = 'created_at' in a && a.created_at ? new Date(a.created_at).getTime() : 0;
          const dateB = 'created_at' in b && b.created_at ? new Date(b.created_at).getTime() : 0;
          return dateB - dateA;
        });
        setComments(sorted as SpotComment[]);
      }
      setCommentsLoading(false);
    }
    void loadComments();
    return () => {
      active = false;
    };
  }, [spot.id]);

  const status = STATUS_META[spot.status] ?? STATUS_META.unexplored;
  const mapyUrl = `https://mapy.com/turisticka?source=coor&id=${spot.lon}%2C${spot.lat}&x=${spot.lon}&y=${spot.lat}&z=16`;

  return (
    <aside className="spot-panel" aria-label={`Detalji lokacije ${spot.name}`}>
      <div className="panel-grabber" />
      <div className="panel-scroll">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">TERENSKA LOKACIJA</p>
            <h2>{spot.name || 'Neimenovana lokacija'}</h2>
          </div>
          <button className="icon-button close-button" onClick={onClose} aria-label="Zatvori detalje">×</button>
        </div>
        <span className="status-badge" style={{ '--status-color': status.color } as React.CSSProperties}>
          <span className="status-dot" />
          {status.label}
        </span>

        <div className="spot-stats">
          <div className="stat-card">
            <span className="stat-icon">✳</span>
            <span className="stat-label">LiDAR ocjena</span>
            <strong>{spot.lidar_rating ? `${spot.lidar_rating} / 5` : 'Nije ocijenjeno'}</strong>
          </div>
          <div className="stat-card">
            <span className="stat-icon">↗</span>
            <span className="stat-label">Nadmorska visina</span>
            <strong>{spot.elevation !== null ? `${spot.elevation} m` : '—'}</strong>
          </div>
        </div>

        {spot.sheet_code && (
          <div className="detail-row">
            <span>DGU list</span>
            <strong>{spot.sheet_code}</strong>
          </div>
        )}
        {spot.description && (
          <section className="description-section">
            <h3>Opis lokacije</h3>
            <p>{spot.description}</p>
          </section>
        )}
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
            <div className="empty-comments">
              <span>⌁</span>
              <p>Još nema bilješki za ovu lokaciju.</p>
            </div>
          ) : (
            <div className="comment-list">
              {comments.map((comment) => {
                const photos = getPhotoUrls(comment.photo_urls);
                const text = comment.content ?? comment.comment ?? comment.body;
                return (
                  <article className="comment-card" key={comment.id}>
                    <div className="comment-meta">
                      <strong>{profileName(comment.profiles) || 'Anonimni istraživač'}</strong>
                      {comment.created_at && (
                        <time>{new Date(comment.created_at).toLocaleDateString('hr-HR')}</time>
                      )}
                    </div>
                    {text && <p>{text}</p>}
                    {photos.length > 0 && (
                      <div className="photo-grid">
                        {photos.map((url, index) => (
                          <a href={url} target="_blank" rel="noreferrer" key={`${url}-${index}`}>
                            <img src={url} alt={`Fotografija s lokacije ${spot.name}`} loading="lazy" />
                          </a>
                        ))}
                      </div>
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

function GuidePage() {
  const sections = [
    {
      number: '01',
      title: 'Preuzimanje DGU LiDAR snimki',
      description: 'Pronađite i preuzmite dostupne LiDAR podatke Državne geodetske uprave za područje Medvednice.',
      icon: '⌖',
    },
    {
      number: '02',
      title: 'Filtriranje u CloudCompareu',
      description: 'Izdvojite Last Returns i primijenite CSF (Cloth Simulation Filter) za uklanjanje vegetacije.',
      icon: '⌘',
    },
    {
      number: '03',
      title: 'Izvoz točaka',
      description: 'Izvezite zanimljive koordinatne točke i zabilježite lokaciju, visinu te LiDAR ocjenu.',
      icon: '↗',
    },
  ];

  return (
    <main className="guide-page">
      <div className="guide-hero">
        <span className="guide-kicker">TERENSKI PRIRUČNIK · VERZIJA 01</span>
        <h1>Od LiDAR snimke<br />do stijene na terenu.</h1>
        <p>Praktični vodič za pronalazak i provjeru potencijalnih boulder lokacija na Medvednici.</p>
        <div className="guide-doodle" aria-hidden="true">⌁</div>
      </div>
      <div className="guide-content">
        <div className="guide-intro">
          <span className="eyebrow">KAKO ISTRAŽIVATI</span>
          <p>Svaka lokacija počinje tragom u podacima. Slijedite korake, a zatim zabilježite što ste pronašli.</p>
        </div>
        <div className="guide-cards">
          {sections.map((section) => (
            <article className="guide-card" key={section.number}>
              <span className="guide-card-icon">{section.icon}</span>
              <span className="guide-number">KORAK {section.number}</span>
              <h2>{section.title}</h2>
              <p>{section.description}</p>
              <span className="coming-soon">VODIČ U PRIPREMI</span>
            </article>
          ))}
        </div>
        <p className="safety-note"><span>!</span> Istražujte odgovorno: poštujte privatni posjed, lokalne propise i prirodu.</p>
      </div>
    </main>
  );
}

export default function App() {
  const [tab, setTab] = useState<Tab>('map');
  const [spots, setSpots] = useState<Spot[]>([]);
  const [selectedSpot, setSelectedSpot] = useState<Spot | null>(null);
  const [enabledStatuses, setEnabledStatuses] = useState<Set<SpotStatus>>(
    () => new Set(Object.keys(STATUS_META) as SpotStatus[]),
  );
  const [baseMap, setBaseMap] = useState<BaseMap>('topo');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    let active = true;
    async function loadSpots() {
      if (!supabase) {
        setLoadError('Dodajte VITE_SUPABASE_URL i VITE_SUPABASE_ANON_KEY u .env.local kako biste učitali lokacije.');
        setLoading(false);
        return;
      }
      const { data, error } = await supabase
        .from('spots')
        .select('id, name, lat, lon, elevation, status, lidar_rating, sheet_code, description');
      if (!active) return;
      if (error) {
        setLoadError(`Lokacije se ne mogu učitati: ${error.message}`);
      } else {
        setSpots((data ?? []) as Spot[]);
        setLoadError('');
      }
      setLoading(false);
    }
    void loadSpots();
    return () => {
      active = false;
    };
  }, []);

  const visibleSpots = useMemo(
    () => spots.filter((spot) => enabledStatuses.has(spot.status)),
    [spots, enabledStatuses],
  );

  function toggleStatus(status: SpotStatus) {
    setEnabledStatuses((current) => {
      const next = new Set(current);
      if (next.has(status)) next.delete(status);
      else next.add(status);
      return next;
    });
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#" onClick={(event) => { event.preventDefault(); setTab('map'); }}>
          <span className="brand-mark" aria-hidden="true"><span /></span>
          <span className="brand-name">MEDVEDNICA<span> / BOULDER ATLAS</span></span>
        </a>
        <nav className="main-nav" aria-label="Glavna navigacija">
          <button className={tab === 'map' ? 'nav-tab active' : 'nav-tab'} onClick={() => setTab('map')}>
            <span className="nav-icon">⌖</span> Karta
          </button>
          <button className={tab === 'guide' ? 'nav-tab active' : 'nav-tab'} onClick={() => setTab('guide')}>
            <span className="nav-icon">☷</span> Upute
          </button>
        </nav>
        <div className="topbar-note"><span className="live-dot" /> ISTRAŽUJ ODGOVORNO</div>
      </header>

      {tab === 'map' ? (
        <main className="map-view">
          <MapContainer
            center={[45.895, 15.948]}
            zoom={13}
            zoomControl={false}
            className="leaflet-map"
            scrollWheelZoom
          >
            <TileLayer
              key={baseMap}
              url={TILE_LAYERS[baseMap].url}
              attribution={TILE_LAYERS[baseMap].attribution}
              maxZoom={19}
            />
            <MapResizer panelOpen={selectedSpot !== null} />
            {visibleSpots.map((spot) => {
              const status = STATUS_META[spot.status] ?? STATUS_META.unexplored;
              return (
                <CircleMarker
                  key={spot.id}
                  center={[spot.lat, spot.lon]}
                  radius={selectedSpot?.id === spot.id ? 10 : 7}
                  pathOptions={{
                    color: '#fffdf8',
                    weight: selectedSpot?.id === spot.id ? 3 : 2,
                    fillColor: status.color,
                    fillOpacity: 0.95,
                  }}
                  eventHandlers={{ click: () => setSelectedSpot(spot) }}
                >
                  <title>{spot.name} — {status.label}</title>
                </CircleMarker>
              );
            })}
          </MapContainer>

          <div className="map-heading">
            <span className="eyebrow">ZAGREBAČKA GORA</span>
            <h1>Medvednica</h1>
            <p><span className="heading-pin">⌖</span> {visibleSpots.length} {visibleSpots.length === 1 ? 'označena lokacija' : 'označenih lokacija'}</p>
          </div>

          <div className="map-controls">
            <div className="base-switcher" aria-label="Odabir podloge karte">
              {(Object.keys(TILE_LAYERS) as BaseMap[]).map((layer) => (
                <button
                  key={layer}
                  className={baseMap === layer ? 'base-option active' : 'base-option'}
                  onClick={() => setBaseMap(layer)}
                  aria-pressed={baseMap === layer}
                >
                  {TILE_LAYERS[layer].name}
                </button>
              ))}
            </div>
            <div className="filter-card">
              <div className="filter-heading">
                <div><span className="filter-kicker">PRIKAZ NA KARTI</span><strong>Filtriraj lokacije</strong></div>
                <span className="filter-count">{visibleSpots.length}</span>
              </div>
              <div className="filter-options">
                {(Object.keys(STATUS_META) as SpotStatus[]).map((status) => (
                  <label className="filter-option" key={status}>
                    <input
                      type="checkbox"
                      checked={enabledStatuses.has(status)}
                      onChange={() => toggleStatus(status)}
                    />
                    <span className="filter-indicator" style={{ '--status-color': STATUS_META[status].color } as React.CSSProperties} />
                    <span>{STATUS_META[status].label}</span>
                  </label>
                ))}
              </div>
            </div>
          </div>

          {(loading || loadError) && (
            <div className={loadError ? 'map-message map-error' : 'map-message'}>
              {loading ? <><span className="spinner" /> Učitavanje lokacija…</> : <><span>!</span> {loadError}</>}
            </div>
          )}

          <div className="map-credit">PODACI O LOKACIJAMA · MEDVEDNICA</div>
          {selectedSpot && <SpotDetails spot={selectedSpot} onClose={() => setSelectedSpot(null)} />}
        </main>
      ) : (
        <GuidePage />
      )}
    </div>
  );
}
