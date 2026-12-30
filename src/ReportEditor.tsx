import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import type { SpotComment, VisitStatus } from './types';
import { supabase } from './lib/supabase';
import { getErrorMessage, getPhotoUrls, uploadReportPhotos } from './lib/reportPhotos';

type ReportPhoto = { file: File; preview: string };

const VISIT_STATUS_LABEL: Record<VisitStatus, string> = {
  confirmed: 'Potvrđen boulder',
  promising: 'Obećavajuće',
  nothing: 'Nema ništa / loša stijena',
};

export function ReportEditor({
  report,
  userId,
  onCancel,
  onSaved,
}: {
  report: SpotComment;
  userId: string;
  onCancel: () => void;
  onSaved: (report: SpotComment) => void;
}) {
  const [body, setBody] = useState(report.body ?? '');
  const [isVisit, setIsVisit] = useState(report.is_visit);
  const [suggestedStatus, setSuggestedStatus] = useState<VisitStatus>(report.suggested_status ?? 'confirmed');
  const [photoUrls, setPhotoUrls] = useState(() => getPhotoUrls(report.photo_urls));
  const [photos, setPhotos] = useState<ReportPhoto[]>([]);
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const photosRef = useRef(photos);
  photosRef.current = photos;

  useEffect(() => () => {
    photosRef.current.forEach(({ preview }) => URL.revokeObjectURL(preview));
  }, []);

  function removePhoto(index: number) {
    setPhotos((current) => {
      const selected = current[index];
      if (selected) URL.revokeObjectURL(selected.preview);
      return current.filter((_, photoIndex) => photoIndex !== index);
    });
  }

  function handlePhotoChange(event: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.target.files ?? []);
    event.target.value = '';
    const available = Math.max(0, 3 - photoUrls.length - photos.length);
    if (selected.length > available) setErrorMessage('Možete priložiti najviše 3 slike po izvještaju.');
    else setErrorMessage('');
    const next = selected.slice(0, available).filter((file) => file.type.startsWith('image/'));
    setPhotos((current) => [
      ...current,
      ...next.map((file) => ({ file, preview: URL.createObjectURL(file) })),
    ]);
  }

  async function saveReport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase) {
      setErrorMessage('Povezivanje sa Supabaseom nije konfigurirano.');
      return;
    }
    if (!body.trim() && photoUrls.length === 0 && photos.length === 0 && !isVisit) {
      setErrorMessage('Dodajte komentar, fotografiju ili označite terenski posjet.');
      return;
    }

    setSaving(true);
    setErrorMessage('');
    try {
      const uploadedUrls = await uploadReportPhotos(photos.map(({ file }) => file), userId);
      const values = {
        body: body.trim() || null,
        photo_urls: [...photoUrls, ...uploadedUrls],
        is_visit: isVisit,
        suggested_status: isVisit ? suggestedStatus : null,
      };
      const { data, error } = await supabase
        .from('comments')
        .update(values)
        .eq('id', report.id)
        .eq('user_id', userId)
        .select('id')
        .maybeSingle();
      if (error) throw new Error(`Izvještaj se ne može spremiti: ${error.message}`);
      if (!data) throw new Error('Izvještaj nije pronađen ili ga više ne možeš uređivati.');

      photos.forEach(({ preview }) => URL.revokeObjectURL(preview));
      setPhotos([]);
      onSaved({ ...report, ...values });
    } catch (error) {
      console.error('Greška pri spremanju izvještaja:', error);
      setErrorMessage(`Izvještaj nije moguće spremiti: ${getErrorMessage(error)}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="report-editor" onSubmit={(event) => void saveReport(event)}>
      <label className="form-field">
        <span>Tekst izvještaja</span>
        <textarea rows={3} value={body} onChange={(event) => setBody(event.target.value)} />
      </label>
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
          <input type="file" accept="image/*" multiple onChange={handlePhotoChange} disabled={photoUrls.length + photos.length >= 3} />
          + Priloži slike ({photoUrls.length + photos.length}/3)
        </label>
        <span>Slike se komprimiraju prije prijenosa</span>
      </div>
      {(photoUrls.length > 0 || photos.length > 0) && (
        <div className="upload-previews">
          {photoUrls.map((url, index) => (
            <div className="upload-preview" key={`${url}-${index}`}>
              <img src={url} alt={`Slika izvještaja ${index + 1}`} />
              <button type="button" onClick={() => setPhotoUrls((current) => current.filter((_, photoIndex) => photoIndex !== index))} aria-label="Ukloni sliku">×</button>
            </div>
          ))}
          {photos.map((photo, index) => (
            <div className="upload-preview" key={photo.preview}>
              <img src={photo.preview} alt={`Pregled nove slike ${index + 1}`} />
              <button type="button" onClick={() => removePhoto(index)} aria-label="Ukloni sliku">×</button>
            </div>
          ))}
        </div>
      )}
      {errorMessage && <p className="inline-error" role="alert">{errorMessage}</p>}
      <div className="report-editor-actions">
        <button type="button" className="button button-secondary" disabled={saving} onClick={onCancel}>Odustani</button>
        <button type="submit" className="button button-primary" disabled={saving}>{saving ? 'Spremanje…' : 'Spremi izvještaj'}</button>
      </div>
    </form>
  );
}
