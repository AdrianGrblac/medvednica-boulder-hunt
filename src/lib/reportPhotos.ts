import imageCompression from 'browser-image-compression';
import { supabase } from './supabase';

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
    const compressed = await imageCompression(file, {
      maxWidthOrHeight: 1600,
      maxSizeMB: 0.3,
      fileType: 'image/webp',
    });
    const path = `${userId}/${Date.now()}_${crypto.randomUUID()}.webp`;
    const { error: uploadError } = await supabase.storage
      .from('spot-photos')
      .upload(path, compressed, { contentType: 'image/webp', upsert: false });
    if (uploadError) throw new Error(`Slika se ne može učitati: ${uploadError.message}`);
    const { data } = supabase.storage.from('spot-photos').getPublicUrl(path);
    uploadedUrls.push(data.publicUrl);
  }

  return uploadedUrls;
}
