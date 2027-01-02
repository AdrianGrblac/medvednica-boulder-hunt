import { supabase } from './supabase';

const MAX_COMPRESSED_DIMENSION = 1600;
const JPEG_QUALITY = 0.82;
const MAX_ORIGINAL_SIZE = 10 * 1024 * 1024;

export function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  if (error !== null && typeof error === 'object') {
    const messages: string[] = [];
    if ('message' in error && typeof error.message === 'string' && error.message.trim()) {
      messages.push(error.message);
    }
    if ('error_description' in error && typeof error.error_description === 'string' && error.error_description.trim()) {
      messages.push(error.error_description);
    }
    if ('statusCode' in error && (typeof error.statusCode === 'string' || typeof error.statusCode === 'number')) {
      messages.push(`status ${error.statusCode}`);
    }
    if (messages.length > 0) return [...new Set(messages)].join(' — ');
  }
  return 'Nepoznata pogreška.';
}

export function getPhotoUrls(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((url): url is string => typeof url === 'string');
  if (typeof value !== 'string' || value.trim() === '') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.filter((url): url is string => typeof url === 'string');
  } catch {
    return [value];
  }
  return [];
}

async function compressPhoto(file: File): Promise<File> {
  let bitmap: ImageBitmap | undefined;
  let image: HTMLImageElement | undefined;
  let objectUrl: string | undefined;

  try {
    let source: CanvasImageSource;
    let width: number;
    let height: number;

    try {
      if (typeof createImageBitmap !== 'function') throw new Error('createImageBitmap nije podržan.');
      bitmap = await createImageBitmap(file);
      source = bitmap;
      width = bitmap.width;
      height = bitmap.height;
    } catch {
      objectUrl = URL.createObjectURL(file);
      image = new Image();
      await new Promise<void>((resolve, reject) => {
        image!.onload = () => resolve();
        image!.onerror = () => reject(new Error(
          `Sliku nije moguće dekodirati (tip: ${file.type || 'nepoznat'}, veličina: ${file.size} bajtova).`,
        ));
        image!.src = objectUrl!;
      });
      source = image;
      width = image.naturalWidth;
      height = image.naturalHeight;
    }

    if (width <= 0 || height <= 0) {
      throw new Error(`Sliku nije moguće dekodirati (tip: ${file.type || 'nepoznat'}, veličina: ${file.size} bajtova).`);
    }

    const scale = Math.min(1, MAX_COMPRESSED_DIMENSION / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Nije moguće pripremiti canvas za kompresiju slike.');
    context.drawImage(source, 0, 0, canvas.width, canvas.height);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        result => result ? resolve(result) : reject(new Error('Canvas nije uspio izvesti JPEG sliku.')),
        'image/jpeg',
        JPEG_QUALITY,
      );
    });
    const name = `${file.name.replace(/\.[^.]+$/, '') || 'photo'}.jpg`;
    return new File([blob], name, { type: 'image/jpeg', lastModified: file.lastModified });
  } finally {
    bitmap?.close();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

export async function uploadReportPhotos(files: File[], userId: string): Promise<string[]> {
  if (!supabase) throw new Error('Povezivanje sa Supabaseom nije konfigurirano.');
  const uploadedUrls: string[] = [];

  for (const file of files) {
    if (file.type.toLowerCase().includes('heic') || file.type.toLowerCase().includes('heif')
      || /\.(heic|heif)$/i.test(file.name)) {
      throw new Error(`Format slike HEIC/HEIF nije podržan za "${file.name}". Odaberi JPEG, PNG ili WebP.`);
    }

    if (file.size === 0) {
      throw new Error(`Sliku "${file.name}" nije moguće pročitati s uređaja. Pokušaj je odabrati ponovno.`);
    }

    let uploadFile: File;
    try {
      uploadFile = await compressPhoto(file);
    } catch (error) {
      console.warn(`Sliku "${file.name}" nije moguće komprimirati; pokušava se prijenos izvornika.`, error);
      if (file.size > MAX_ORIGINAL_SIZE) {
        throw new Error(`Sliku "${file.name}" nije moguće komprimirati, a veća je od 10 MB: ${getErrorMessage(error)}`, { cause: error });
      }
      uploadFile = file;
    }

    const safeUserId = userId.replace(/[^A-Za-z0-9_-]/g, '_') || 'user';
    const extension = uploadFile === file
      ? file.name.match(/\.([a-z0-9]{1,10})$/i)?.[1]?.toLowerCase() || 'bin'
      : 'jpg';
    const path = `${safeUserId}/${Date.now()}_${crypto.randomUUID()}.${extension}`;
    try {
      const { error: uploadError } = await supabase.storage
        .from('spot-photos')
        .upload(path, uploadFile, { contentType: uploadFile.type || 'application/octet-stream', upsert: false });
      if (uploadError) throw uploadError;
      const { data } = supabase.storage.from('spot-photos').getPublicUrl(path);
      uploadedUrls.push(data.publicUrl);
    } catch (error) {
      throw new Error(`Fotografiju "${file.name}" nije moguće prenijeti: ${getErrorMessage(error)}`, { cause: error });
    }
  }

  return uploadedUrls;
}
