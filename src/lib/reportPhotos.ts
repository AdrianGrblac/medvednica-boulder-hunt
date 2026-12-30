import imageCompression from 'browser-image-compression';
import { supabase } from './supabase';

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

export async function uploadReportPhotos(files: File[], userId: string): Promise<string[]> {
  if (!supabase) throw new Error('Povezivanje sa Supabaseom nije konfigurirano.');
  const uploadedUrls: string[] = [];

  for (const file of files) {
    if (file.type.toLowerCase().includes('heic') || file.type.toLowerCase().includes('heif')
      || /\.(heic|heif)$/i.test(file.name)) {
      throw new Error(`Format slike HEIC/HEIF nije podržan za "${file.name}". Odaberi JPEG, PNG ili WebP.`);
    }

    let compressed: File;
    try {
      compressed = await imageCompression(file, {
        maxWidthOrHeight: 1600,
        maxSizeMB: 0.3,
        fileType: 'image/webp',
      });
    } catch (error) {
      throw new Error(`Sliku "${file.name}" nije moguće komprimirati: ${getErrorMessage(error)}`, { cause: error });
    }

    const safeUserId = userId.replace(/[^A-Za-z0-9_-]/g, '_') || 'user';
    const path = `${safeUserId}/${Date.now()}_${crypto.randomUUID()}.webp`;
    try {
      const { error: uploadError } = await supabase.storage
        .from('spot-photos')
        .upload(path, compressed, { contentType: 'image/webp', upsert: false });
      if (uploadError) throw uploadError;
      const { data } = supabase.storage.from('spot-photos').getPublicUrl(path);
      uploadedUrls.push(data.publicUrl);
    } catch (error) {
      throw new Error(`Fotografiju "${file.name}" nije moguće prenijeti: ${getErrorMessage(error)}`, { cause: error });
    }
  }

  return uploadedUrls;
}
