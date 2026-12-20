import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import shapefile from 'shapefile';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const inputDirectories = ['raw-data', 'raw data'];
let inputDirectory;

for (const directory of inputDirectories) {
  try {
    await stat(path.join(root, directory, 'dof2.shp'));
    await stat(path.join(root, directory, 'dof2.dbf'));
    inputDirectory = path.join(root, directory);
    break;
  } catch {
    // Try the next supported source directory.
  }
}

if (!inputDirectory) {
  throw new Error('Nedostaju raw-data/dof2.shp i raw-data/dof2.dbf.');
}

const source = await shapefile.open(
  path.join(inputDirectory, 'dof2.shp'),
  path.join(inputDirectory, 'dof2.dbf'),
);
const rows = ['name,minX,minY,maxX,maxY'];

function visitCoordinates(coordinates, bounds) {
  if (
    Array.isArray(coordinates)
    && coordinates.length >= 2
    && typeof coordinates[0] === 'number'
    && typeof coordinates[1] === 'number'
  ) {
    bounds.minX = Math.min(bounds.minX, coordinates[0]);
    bounds.minY = Math.min(bounds.minY, coordinates[1]);
    bounds.maxX = Math.max(bounds.maxX, coordinates[0]);
    bounds.maxY = Math.max(bounds.maxY, coordinates[1]);
    return;
  }
  if (Array.isArray(coordinates)) {
    for (const coordinate of coordinates) visitCoordinates(coordinate, bounds);
  }
}

function escapeCsv(value) {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

let count = 0;
let missingNameCount = 0;
while (true) {
  const result = await source.read();
  if (result.done) break;

  const feature = result.value;
  const geometry = feature?.geometry;
  if (!geometry || !['Polygon', 'MultiPolygon'].includes(geometry.type)) {
    throw new Error(`Zapis ${count + 1} nije poligon.`);
  }

  const properties = feature.properties ?? {};
  const nameField = Object.keys(properties).find((key) => key.toLowerCase() === 'nomenclatu');
  const name = nameField ? String(properties[nameField] ?? '').trim() : '';
  if (!name) {
    missingNameCount += 1;
    continue;
  }

  const bounds = {
    minX: Infinity,
    minY: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
  };
  visitCoordinates(geometry.coordinates, bounds);
  if (!Number.isFinite(bounds.minX) || !Number.isFinite(bounds.minY)
    || !Number.isFinite(bounds.maxX) || !Number.isFinite(bounds.maxY)) {
    throw new Error(`Zapis ${count + 1} nema valjane koordinate.`);
  }

  rows.push([
    escapeCsv(name),
    Math.round(bounds.minX),
    Math.round(bounds.minY),
    Math.round(bounds.maxX),
    Math.round(bounds.maxY),
  ].join(','));
  count += 1;
}

const outputDirectory = path.join(root, 'public');
const outputPath = path.join(outputDirectory, 'dof2_hr.csv');
await mkdir(outputDirectory, { recursive: true });
await writeFile(outputPath, `${rows.join('\n')}\n`, 'utf8');

const { size } = await stat(outputPath);
console.log(`Zapisano ${count.toLocaleString('hr-HR')} listova u public/dof2_hr.csv (${size.toLocaleString('hr-HR')} bajtova).`);
if (missingNameCount > 0) {
  console.warn(`Preskočeno ${missingNameCount.toLocaleString('hr-HR')} poligona bez oznake nomenclatu.`);
}
